import Foundation

// Preserve every original token in the worker report. This derived text is
// only for Mandarin search and comparison, never for timing or exact quotes.
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let raw = String(data: input, encoding: .utf8),
      let text = raw.applyingTransform(StringTransform("Traditional-Simplified"), reverse: false)
else { exit(1) }
FileHandle.standardOutput.write(Data(text.utf8))
