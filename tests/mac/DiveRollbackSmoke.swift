import Foundation
import CryptoKit

// Use the two signed companion binaries, including the one shipped with the
// original app. They inspect disposable copies through their own Draft and
// Playback implementations. Neither app is installed or launched.
@main
enum DiveRollbackSmoke {
    private enum Failure: Error { case mismatch }
    private struct PlaybackReport: Decodable, Equatable {
        let samples: [Int]
        let gains: [Double]
        let duration: Double
        let tracks: Int
    }
    private static func engine(_ bundle:URL) -> URL {
        bundle.appendingPathComponent("Contents/Resources/engine/bin/vite-cut-engine")
    }
    private static func inspect(_ bundle: URL, _ root: URL, _ work: URL) throws -> PlaybackReport {
        let child = Process(), pipe = Pipe()
        child.executableURL = bundle.appendingPathComponent("Contents/MacOS/vite-cut-review")
        child.arguments = ["review",root.path,engine(bundle).path]
        child.environment = ["HOME":work.path,"TMPDIR":work.path,"LANG":"en_US.UTF-8"]
        child.currentDirectoryURL = work
        child.standardOutput = pipe
        child.standardError = FileHandle.nullDevice
        child.standardInput = FileHandle.nullDevice
        try child.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        child.waitUntilExit()
        guard child.terminationStatus == 0 else { throw Failure.mismatch }
        return try JSONDecoder().decode(PlaybackReport.self,from:data)
    }
    private static func digest(_ root:URL) throws -> [Data] {
        try ["project.concat","concat.json"].map {
            Data(SHA256.hash(data:try Data(contentsOf:root.appendingPathComponent("draft/"+$0))))
        }
    }
    static func main() async {
        var step = "create"
        do {
            let args = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath:$0) }
            let (legacy, experimental, movie, work) = (args[0],args[1],args[2],args[3])
            let root = work.appendingPathComponent(UUID().uuidString)
            let (base,_) = try await Draft.open(root:root,executable:engine(legacy),create:.landscape)
            let project = try await base.add([movie,movie.deletingLastPathComponent().appendingPathComponent("clock.wav")])
            guard let audio = project.audioClips.first, let video = project.visualClips.first else { throw Failure.mismatch }
            await base.close()
            let setup = try Engine(root:root,executable:engine(legacy))
            let path = root.appendingPathComponent("draft").path
            _ = try await setup.call("project_open",["path":path])
            for (at, value) in [(0.0,0.25),(0.3,0.65),(0.8,0.5)] {
                let change:[String:Any] = ["op":"setClipKey","clipId":audio.id,"property":"volume","at":at,"value":value]
                _ = try await setup.call("edit_apply",["path":path,"command":change])
            }
            _ = try await setup.call("project_save",["path":path])
            await setup.close()
            let before = try digest(root)
            step = "legacy-parent"
            let original = try inspect(legacy,root,work)
            step = "dive-parent"
            guard try inspect(experimental,root,work) == original, original.samples == [120],
                  original.gains.count == 3 else { throw Failure.mismatch }
            step = "split"
            let (upgraded,_) = try await Draft.open(root:root,executable:engine(experimental))
            let gate = DiveGate()
            let plan = try await DiveEdit.prepare(parent:upgraded,clipID:video.id,frame:180,locks:[],gate:gate)
            let copy = try await DiveEdit.confirm(plan,parent:upgraded,executable:engine(experimental),locks:[],gate:gate)
            await upgraded.close()
            step = "rollback"
            let splitDigest = try digest(copy)
            let split = try inspect(experimental,copy,work)
            let rolledBack = try inspect(legacy,copy,work)
            guard split == rolledBack, split.samples == [90,210], split.gains == original.gains,
                  split.duration == original.duration, try inspect(legacy,root,work) == original,
                  try digest(root) == before, try digest(copy) == splitDigest else { throw Failure.mismatch }
            print(#"{"status":"passed","checks":["legacy-to-dive","dive-to-legacy","gain-curve","parent-unchanged","copy-unchanged"]}"#)
        } catch {
            FileHandle.standardError.write(Data(("failed: "+step+"\n").utf8))
            exit(1)
        }
    }
}
