import ExpoModulesCore
import Foundation

public final class PiDesktopSafeHttpModule: Module {
  private let lock = NSLock()
  private var requests: [String: SafeHttpRequest] = [:]
  private var cancelled: [String: TimeInterval] = [:]
  private var destroyed = false

  public func definition() -> ModuleDefinition {
    Name("PiDesktopSafeHttp")
    AsyncFunction("request") { (id: String, url: String, method: String, headers: [String: String],
      body: String?, maxBytes: Int, timeoutMs: Int, promise: Promise) in
      self.start(id: id, url: url, method: method, headers: headers, body: body,
        maxBytes: maxBytes, timeoutMs: timeoutMs, promise: promise)
    }
    Function("cancel") { (id: String) in
      self.lock.lock()
      self.pruneCancelled()
      if id.count <= 128 { self.cancelled[id] = ProcessInfo.processInfo.systemUptime }
      if self.cancelled.count > 128, let oldest = self.cancelled.min(by: { $0.value < $1.value })?.key {
        self.cancelled.removeValue(forKey: oldest)
      }
      let request = self.requests[id]
      self.lock.unlock()
      request?.cancel()
    }
    OnDestroy {
      self.lock.lock()
      self.destroyed = true
      let active = Array(self.requests.values)
      self.requests.removeAll()
      self.cancelled.removeAll()
      self.lock.unlock()
      active.forEach { $0.cancel() }
    }
  }

  private func pruneCancelled() {
    let now = ProcessInfo.processInfo.systemUptime
    cancelled = cancelled.filter { now - $0.value < 30 }
  }

  private func start(id: String, url: String, method: String, headers: [String: String], body: String?,
    maxBytes: Int, timeoutMs: Int, promise: Promise) {
    guard id.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil,
      url.count <= 4096, let target = URL(string: url), target.scheme == "https", target.host != nil,
      target.user == nil, target.password == nil, target.fragment == nil,
      ["GET", "POST"].contains(method), (1...65536).contains(maxBytes), (1...10000).contains(timeoutMs),
      !(method == "GET" && body != nil), (body?.utf8.count ?? 0) <= 65536, headers.count <= 8,
      headers.allSatisfy({ ["accept", "authorization", "content-type"].contains($0.key.lowercased()) &&
        $0.value.count <= 4096 && !$0.value.contains("\r") && !$0.value.contains("\n") }) else {
      promise.reject("ERR_SAFE_HTTP_INPUT", "Invalid secure HTTP request")
      return
    }
    var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: Double(timeoutMs) / 1000)
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    if method == "POST" { request.httpBody = (body ?? "").data(using: .utf8) }
    let operation = SafeHttpRequest(request: request, maxBytes: maxBytes, timeout: Double(timeoutMs) / 1000) { [weak self] result in
      if let owner = self {
        owner.lock.lock()
        owner.requests.removeValue(forKey: id)
        owner.lock.unlock()
      }
      switch result {
      case .success(let value): promise.resolve(value)
      case .failure: promise.reject("ERR_SAFE_HTTP_RESPONSE", "Secure HTTP response rejected or cancelled")
      }
    }
    lock.lock()
    pruneCancelled()
    if destroyed || cancelled.removeValue(forKey: id) != nil {
      lock.unlock()
      promise.reject("ERR_SAFE_HTTP_CANCELLED", "Secure HTTP request cancelled")
      return
    }
    if requests.count >= 8 || requests[id] != nil {
      lock.unlock()
      promise.reject("ERR_SAFE_HTTP_CAPACITY", "Secure HTTP request limit exceeded")
      return
    }
    requests[id] = operation
    lock.unlock()
    operation.start()
  }
}

private enum SafeHttpFailure: Error { case rejected }

private final class SafeHttpRequest: NSObject, URLSessionDataDelegate {
  private let lock = NSLock()
  private let request: URLRequest
  private let maxBytes: Int
  private let timeout: TimeInterval
  private let completion: (Result<[String: Any], Error>) -> Void
  private var session: URLSession?
  private var task: URLSessionDataTask?
  private var data = Data()
  private var status = 0
  private var finished = false

  init(request: URLRequest, maxBytes: Int, timeout: TimeInterval,
    completion: @escaping (Result<[String: Any], Error>) -> Void) {
    self.request = request
    self.maxBytes = maxBytes
    self.timeout = timeout
    self.completion = completion
  }

  func start() {
    lock.lock()
    defer { lock.unlock() }
    guard !finished else { return }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = timeout
    configuration.timeoutIntervalForResource = timeout
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    self.session = session
    let task = session.dataTask(with: request)
    self.task = task
    task.resume()
  }

  func cancel() { finish(.failure(SafeHttpFailure.rejected)) }

  private func finish(_ result: Result<[String: Any], Error>) {
    lock.lock()
    if finished { lock.unlock(); return }
    finished = true
    let session = self.session
    self.session = nil
    self.task = nil
    data.removeAll()
    lock.unlock()
    session?.invalidateAndCancel()
    completion(result)
  }

  // Refuse before URLSession issues the redirected request, including same-origin redirects.
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
    finish(.failure(SafeHttpFailure.rejected))
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = response as? HTTPURLResponse, !(300...399).contains(http.statusCode),
      response.expectedContentLength <= Int64(maxBytes) else {
      completionHandler(.cancel)
      finish(.failure(SafeHttpFailure.rejected))
      return
    }
    lock.lock()
    let stopped = finished
    status = http.statusCode
    lock.unlock()
    completionHandler(stopped ? .cancel : .allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
    lock.lock()
    if finished { lock.unlock(); return }
    if chunk.count > maxBytes - data.count {
      lock.unlock()
      finish(.failure(SafeHttpFailure.rejected))
      return
    }
    data.append(chunk)
    lock.unlock()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    let value = error == nil && status > 0 ? String(data: data, encoding: .utf8) : nil
    let result: Result<[String: Any], Error> = value.map { .success(["status": status, "body": $0]) }
      ?? .failure(SafeHttpFailure.rejected)
    lock.unlock()
    finish(result)
  }
}
