using System;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace SyncLink.Client
{
    /// <summary>An answer of the sync API: its HTTP status and body (JSON text).</summary>
    public sealed class TransportResponse
    {
        public TransportResponse(int status, string body)
        {
            Status = status;
            Body = body;
        }

        public int Status { get; }
        public string Body { get; }
    }

    /// <summary>How the client reaches the server: HTTP by default; tests and special platforms bring their own.</summary>
    public interface ISyncTransport
    {
        /// <summary>
        /// A JSON request to the sync port. Throws only when the server could not be reached (the
        /// client reports it as <c>offline</c>); any HTTP status is an answer.
        /// </summary>
        Task<TransportResponse> RequestAsync(string method, string path, string? jsonBody, string? token, CancellationToken cancellationToken = default);
    }

    /// <summary>HTTP against the server's sync URL, e.g. https://sync.example.com (container port 3001).</summary>
    public sealed class HttpTransport : ISyncTransport, IDisposable
    {
        private readonly HttpClient http;
        private readonly bool ownsClient;
        private readonly string baseUrl;
        private readonly TimeSpan timeout;

        /// <param name="baseUrl">The sync URL (the sync port, not the admin one).</param>
        /// <param name="httpClient">A client of the app's (its handler, proxy, certificates); one of its own when null.</param>
        /// <param name="timeout">Per request; 60 seconds by default.</param>
        public HttpTransport(string baseUrl, HttpClient? httpClient = null, TimeSpan? timeout = null)
        {
            this.baseUrl = baseUrl.TrimEnd('/');
            ownsClient = httpClient == null;
            http = httpClient ?? new HttpClient { Timeout = System.Threading.Timeout.InfiniteTimeSpan };
            this.timeout = timeout ?? TimeSpan.FromSeconds(60);
        }

        public async Task<TransportResponse> RequestAsync(string method, string path, string? jsonBody, string? token, CancellationToken cancellationToken = default)
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            cts.CancelAfter(timeout);
            using var request = new HttpRequestMessage(new HttpMethod(method), baseUrl + path);
            if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            if (jsonBody != null) request.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
            try
            {
                using var response = await http.SendAsync(request, cts.Token).ConfigureAwait(false);
                var body = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                return new TransportResponse((int)response.StatusCode, body);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                throw new TimeoutException($"No answer within {timeout.TotalSeconds} seconds");
            }
        }

        public void Dispose()
        {
            if (ownsClient) http.Dispose();
        }
    }
}
