using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        bool firstInstance;
        using (var session = new Mutex(true, InstallationMutex(), out firstInstance))
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            if (!firstInstance)
            {
                MessageBox.Show("tlimer is already open.", "tlimer", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            using (var window = new TlimerWindow())
            {
                Application.Run(window);
            }
        }
    }

    private static string InstallationMutex()
    {
        string directory = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory)
            .TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant();
        using (var sha256 = SHA256.Create())
        {
            return @"Local\tlimer.Desktop." + BitConverter.ToString(sha256.ComputeHash(Encoding.UTF8.GetBytes(directory)));
        }
    }
}

internal sealed class TlimerWindow : Form
{
    private readonly string directory = AppDomain.CurrentDomain.BaseDirectory;
    private readonly Label loading = new Label();
    private Process backend;
    private WebView2 view;
    private TaskCompletionSource<bool> plannerCloseResponse;
    private volatile string serverError;
    private bool viewLoaded;
    private bool closeApproved;
    private bool closing;

    public TlimerWindow()
    {
        Text = "tlimer";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Size = new Size(1060, 780);
        MinimumSize = new Size(360, 420);
        StartPosition = FormStartPosition.CenterScreen;
        loading.Dock = DockStyle.Fill;
        loading.TextAlign = ContentAlignment.MiddleCenter;
        loading.Text = "Starting tlimer…";
        Controls.Add(loading);
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try
        {
            Uri address = await StartBackend();
            if (closing) return;

            view = new WebView2
            {
                Dock = DockStyle.Fill,
                CreationProperties = new CoreWebView2CreationProperties
                {
                    UserDataFolder = Path.Combine(directory, "webview")
                }
            };
            Controls.Add(view);
            loading.BringToFront();
            await view.EnsureCoreWebView2Async();
            if (closing) return;

            string origin = address.GetLeftPart(UriPartial.Authority);
            view.CoreWebView2.NavigationStarting += (sender, args) =>
            {
                Uri destination;
                args.Cancel = !Uri.TryCreate(args.Uri, UriKind.Absolute, out destination)
                    || destination.GetLeftPart(UriPartial.Authority) != origin;
            };
            view.CoreWebView2.NewWindowRequested += (sender, args) => { args.Handled = true; };
            view.CoreWebView2.WebMessageReceived += (sender, args) =>
            {
                if (plannerCloseResponse == null) return;
                string message = args.TryGetWebMessageAsString();
                if (message == "tlimer:planner-saved") plannerCloseResponse.TrySetResult(true);
                if (message == "tlimer:planner-unsaved") plannerCloseResponse.TrySetResult(false);
            };
            view.NavigationCompleted += (sender, args) =>
            {
                viewLoaded = args.IsSuccess;
                if (args.IsSuccess)
                {
                    loading.Hide();
                }
                else
                {
                    loading.Text = "Could not load tlimer. Close the window and try again.";
                }
            };
            view.Source = address;
        }
        catch (Exception error)
        {
            if (closing) return;
            StopBackend();
            loading.Text = "Could not start tlimer.\n\n" + error.Message;
        }
    }

    private async Task<Uri> StartBackend()
    {
        string python = Path.Combine(directory, "python", "python.exe");
        if (!File.Exists(python))
            python = File.ReadAllText(Path.Combine(directory, "python-path.txt")).Trim();
        if (!File.Exists(python))
            throw new FileNotFoundException("The configured Windows Python installation could not be found.");

        backend = new Process();
        backend.StartInfo = new ProcessStartInfo(python, "-B app.py --desktop-host --port 0")
        {
            WorkingDirectory = directory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        backend.ErrorDataReceived += (sender, args) =>
        {
            if (!String.IsNullOrWhiteSpace(args.Data)) serverError = args.Data;
        };
        backend.Start();
        backend.BeginErrorReadLine();
        Task<string> ready = backend.StandardOutput.ReadLineAsync();
        if (await Task.WhenAny(ready, Task.Delay(15000)) != ready)
            throw new TimeoutException("The local server did not respond in time.");

        const string prefix = "tlimer is ready at ";
        string line = await ready;
        Uri address;
        if (line == null || !line.StartsWith(prefix, StringComparison.Ordinal)
            || !Uri.TryCreate(line.Substring(prefix.Length), UriKind.Absolute, out address)
            || address.Scheme != Uri.UriSchemeHttp || address.Host != "127.0.0.1")
            throw new InvalidOperationException(serverError ?? "The local server did not start.");
        return address;
    }

    private void StopBackend()
    {
        if (backend == null) return;
        try
        {
            if (!backend.HasExited) backend.StandardInput.Close();
        }
        catch (InvalidOperationException) { }
        catch (IOException) { }
        finally
        {
            backend.Dispose();
            backend = null;
        }
    }

    protected override async void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.Cancel || closeApproved || !viewLoaded || e.CloseReason == CloseReason.WindowsShutDown)
            return;

        e.Cancel = true;
        if (plannerCloseResponse != null) return;
        var response = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        plannerCloseResponse = response;
        bool saved = false;
        try
        {
            view.CoreWebView2.PostWebMessageAsString("tlimer:flush-planner");
            saved = await Task.WhenAny(response.Task, Task.Delay(5000)) == response.Task && await response.Task;
        }
        catch (InvalidOperationException) { }
        finally
        {
            plannerCloseResponse = null;
        }

        if (saved || MessageBox.Show(this, "The Planner may have unsaved changes. Close tlimer anyway?",
            "tlimer", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes)
        {
            closeApproved = true;
            Close();
        }
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        closing = true;
        StopBackend();
        base.OnFormClosed(e);
    }
}
