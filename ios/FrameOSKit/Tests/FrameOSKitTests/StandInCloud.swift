import Foundation
import Network

/// A plane that answers each path with one fixed JSON body, on a port of its
/// own on this machine: for what a client does with an answer (the cookies it
/// keeps) that no real plane is needed for. The UI tests have it too
/// (AddFrameUITests; project.yml), and change its answers as they go on.
final class StandInCloud: @unchecked Sendable {
    struct Answer {
        var body: String
        /// The answer's `Set-Cookie`.
        var cookie: String?
        var status = 200
    }

    private var answers: [String: Answer]
    private let listener: NWListener
    private let queue = DispatchQueue(label: "net.frameos.stand-in-cloud")

    init(_ answers: [String: Answer]) throws {
        self.answers = answers
        let parameters = NWParameters.tcp
        // Loopback alone: no firewall question, nobody else's business.
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    /// Its address, once it listens.
    func start() async throws -> URL {
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            connection.start(queue: self.queue)
            self.read(connection, Data())
        }
        let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready:
                    listener.stateUpdateHandler = nil
                    continuation.resume(returning: listener.port?.rawValue ?? 0)
                case .failed(let error):
                    listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
        return URL(string: "http://127.0.0.1:\(port)")!
    }

    func stop() { listener.cancel() }

    /// What `path` answers from now on.
    func answer(_ path: String, _ body: String, status: Int = 200) {
        queue.sync { answers[path] = Answer(body: body, status: status) }
    }

    private func read(_ connection: NWConnection, _ soFar: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [self] data, _, isComplete, error in
            let received = soFar + (data ?? Data())
            if let path = Self.path(of: received) {
                answer(connection, path)
            } else if isComplete || error != nil {
                connection.cancel()
            } else {
                read(connection, received)
            }
        }
    }

    /// The path of a request that is all here, its body too; nil until then.
    private static func path(of request: Data) -> String? {
        guard let end = request.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: request[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let length = head.first { $0.lowercased().hasPrefix("content-length:") }
            .flatMap { Int($0.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) } ?? 0
        guard request.distance(from: end.upperBound, to: request.endIndex) >= length else { return nil }
        // "POST /api/auth/app/token HTTP/1.1"
        return head[0].components(separatedBy: " ").dropFirst().first
    }

    private func answer(_ connection: NWConnection, _ path: String) {
        let known = answers[path]
        let body = Data((known?.body ?? #"{"error":"not_found"}"#).utf8)
        let status = known?.status ?? 404
        var head = "HTTP/1.1 \(status) \(HTTPURLResponse.localizedString(forStatusCode: status))\r\n"
        head += "Content-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n"
        if let cookie = known?.cookie { head += "Set-Cookie: \(cookie)\r\n" }
        connection.send(content: Data((head + "\r\n").utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
    }
}
