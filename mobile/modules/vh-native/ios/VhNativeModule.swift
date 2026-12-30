import CommonCrypto
import ExpoModulesCore
import Foundation

public final class VhNativePendingSummon: @unchecked Sendable {
  public static let shared = VhNativePendingSummon()
  private let lock = NSLock()
  private var pendingMode: String?
  private var pendingPrompt: String?

  public func set(mode: String, prompt: String? = nil) {
    lock.lock()
    defer { lock.unlock() }
    pendingMode = mode
    pendingPrompt = prompt
  }

  public func consume() -> [String: String]? {
    lock.lock()
    defer { lock.unlock() }
    guard let mode = pendingMode else { return nil }
    var result: [String: String] = ["mode": mode]
    if let p = pendingPrompt, !p.isEmpty {
      result["prompt"] = p
    }
    pendingMode = nil
    pendingPrompt = nil
    return result
  }
}

public class VhNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("VhNative")

    // Hardware-accelerated PBKDF2-HMAC-SHA256 (~8ms for 100k iterations on iPhone)
    AsyncFunction("pbkdf2Sha256Base64") { (password: String, salt: String, iterations: Int, keyLen: Int) -> String in
      let pwdData = Array(password.utf8)
      let saltData = Array(salt.utf8)
      let outLen = max(1, min(keyLen, 128))
      let rounds = UInt32(max(1, iterations))
      var derived = [UInt8](repeating: 0, count: outLen)

      let status: Int32 = derived.withUnsafeMutableBytes { derivedBuf in
        saltData.withUnsafeBytes { saltBuf in
          CCKeyDerivationPBKDF(
            CCPBKDFAlgorithm(kCCPBKDF2),
            password,
            pwdData.count,
            saltBuf.bindMemory(to: UInt8.self).baseAddress,
            saltData.count,
            CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
            rounds,
            derivedBuf.bindMemory(to: UInt8.self).baseAddress,
            outLen
          )
        }
      }

      if status != kCCSuccess {
        throw NSError(domain: "VhNative", code: Int(status), userInfo: [NSLocalizedDescriptionKey: "PBKDF2 failed"])
      }
      return Data(derived).base64EncodedString()
    }

    Function("consumePendingSummon") { () -> [String: String]? in
      return VhNativePendingSummon.shared.consume()
    }

    // No-op stubs on iOS for Android-only foreground wake helpers
    AsyncFunction("startAndroidWakeService") { (_ agentName: String) -> Bool in
      return false
    }

    AsyncFunction("stopAndroidWakeService") { () -> Bool in
      return true
    }

    Function("isAndroidWakeServiceRunning") { () -> Bool in
      return false
    }

    Function("setAndroidRecognizerBeepMuted") { (_ muted: Bool) in
      // Android only
    }

    Function("bringAppToFront") { () in
      // Android only
    }
  }
}
