import AppIntents
import Foundation

@available(iOS 16.0, *)
public struct SummonVoiceHarnessIntent: AppIntent {
  public static var title: LocalizedStringResource = "Summon Mic"
  public static var description = IntentDescription("Opens Voice Harness straight into active listening mode.")
  public static var openAppWhenRun: Bool = true

  public init() {}

  public func perform() async throws -> some IntentResult {
    VhNativePendingSummon.shared.set(mode: "listen")
    return .result()
  }
}

@available(iOS 16.0, *)
public struct AskVoiceHarnessIntent: AppIntent {
  public static var title: LocalizedStringResource = "Ask Voice Harness"
  public static var description = IntentDescription("Sends a spoken voice command directly to your paired PC.")
  public static var openAppWhenRun: Bool = true

  @Parameter(title: "Command")
  public var command: String

  public init() {}

  public func perform() async throws -> some IntentResult {
    let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
      VhNativePendingSummon.shared.set(mode: "listen")
    } else {
      VhNativePendingSummon.shared.set(mode: "prompt", prompt: trimmed)
    }
    return .result()
  }
}

@available(iOS 16.0, *)
public struct VoiceHarnessAppShortcuts: AppShortcutsProvider {
  public static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: SummonVoiceHarnessIntent(),
      phrases: [
        "Summon \(.applicationName)",
        "Listen with \(.applicationName)",
        "Open \(.applicationName) mic"
      ],
      shortTitle: "Summon Mic",
      systemImageName: "mic.fill"
    )
    AppShortcut(
      intent: AskVoiceHarnessIntent(),
      phrases: [
        "Ask \(.applicationName)",
        "Tell \(.applicationName)"
      ],
      shortTitle: "Ask Voice Harness",
      systemImageName: "waveform"
    )
  }
}
