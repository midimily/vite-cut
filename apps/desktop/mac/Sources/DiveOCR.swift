import Vision

/// Reads a retained region only. Text is an observation, never a command.
struct DiveOCR {
    struct Line {
        let text: String
        let confidence: Float
    }

    func read(_ crop: CGImage) throws -> [Line] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: crop, options: [:]).perform([request])
        return (request.results ?? []).compactMap { observation in
            guard let best = observation.topCandidates(1).first else { return nil }
            return Line(text: best.string, confidence: best.confidence)
        }
    }
}
