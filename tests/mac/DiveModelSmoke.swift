import Foundation

@main
struct DiveModelSmoke {
    static func main() async {
        var phase = "protocol"
        do { try await verify { phase = $0 } }
        catch {
            let reason = (error as? DiveWire.Failure).map { String(describing:$0) } ?? "system"
            FileHandle.standardError.write(Data(("failed: " + phase + "-" + reason + "\n").utf8))
            exit(1)
        }
    }
    static func verify(_ phase:(String)->Void) async throws {
        let args = CommandLine.arguments
        let resources = URL(fileURLWithPath: args[1])
        let a = try Data(contentsOf: URL(fileURLWithPath:args[2]))
        let b = try Data(contentsOf: URL(fileURLWithPath:args[3]))
        let pcm = try Data(contentsOf: URL(fileURLWithPath:args[4]))
        let voice = DiveModel(resources: resources, mode:.voice)
        let visual = DiveModel(resources: resources, mode:.vision)
        var results = [String:Any]()
        func ms(_ start: UInt64) -> Double { Double(DispatchTime.now().uptimeNanoseconds-start)/1e6 }
        let bad = DiveWire.Request(requestId:UUID(), epoch:4, mode:.vision, refs:[2,1], lengths:[1,2])
        precondition(!bad.valid)
        let huge = DiveWire.Request(requestId:UUID(), epoch:4, mode:.vision, refs:[1], lengths:[8*1024*1024+1])
        precondition(!huge.valid)
        let req = DiveWire.Request(requestId:UUID(),epoch:2,mode:.vision,refs:[1],lengths:[a.count])
        let good = DiveWire.Answer(requestId:req.requestId,epoch:2,features:[.init(ref:1, faces:0,labels:[],distance:nil)],transcript:nil)
        var dict = try JSONSerialization.jsonObject(with:JSONEncoder().encode(good)) as! [String:Any]
        for (key,value) in ["operation":"send","epoch":3,"features":[["ref":12,"labels":[],"faces":0]]] as [String:Any] {
            let original = dict[key]
            dict[key] = value
            let bytes = try JSONSerialization.data(withJSONObject:dict)
            precondition((try? DiveWire.Answer.read(bytes,for:req)) == nil)
            dict[key] = original
        }
        results["invalidRejected"] = 5
        for i in 0..<2 {
            phase("speech-\(i)")
            let start = DispatchTime.now().uptimeNanoseconds
            let answer = try await voice.infer(epoch:i,refs:[0],inputs:[pcm])
            results[i == 0 ? "voiceColdMs":"voiceWarmMs"] = ms(start)
            guard let s = answer.transcript, !s.isEmpty else { throw DiveWire.Failure.invalid }
            results["speechRecognized"] = s.contains("吃") && (s.contains("一家") || s.contains("今天"))
        }
        await voice.stop()
        phase("timeout")
        do {
            _ = try await visual.infer(epoch:1,refs:[0],inputs:[a],timeout:0.001)
            throw DiveWire.Failure.invalid
        } catch DiveWire.Failure.timeout { results["timeout"] = true }
        for n in [1,3,6] {
            let bytes = (0..<n).map { $0 < 2 ? a : b }
            var samples = [Double]()
            for i in 0..<(n == 3 ? 10:2) {
                phase("vision-\(n)-\(i)")
                let start = DispatchTime.now().uptimeNanoseconds
                let answer = try await visual.infer(epoch:i,refs:Array(0..<n),inputs:bytes)
                samples.append(ms(start))
                precondition(answer.features.count == n)
                if n >= 3 {
                    guard let same = answer.features[1].distance, let other = answer.features[2].distance,
                          same < other else { throw DiveWire.Failure.invalid }
                }
            }
            results["vision\(n)Ms"] = samples
        }
        await visual.stop()
        let missing = DiveModel(resources:resources.appendingPathComponent("missing"),mode:.vision)
        do { _ = try await missing.infer(epoch:1,refs:[1],inputs:[a]); preconditionFailure() }
        catch { results["missing"] = true }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:results))
    }
}
