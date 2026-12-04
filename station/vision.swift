import Foundation
import ImageIO
import Vision

struct Candidate: Encodable {
    let kind: String
    let value: String
    let confidence: Float
}

struct Reading: Encodable {
    let candidates: [Candidate]
    let elapsedMs: Double
}

enum ReaderError: Error {
    case invalidImage
    case excessiveResolution
}

do {
    let bytes = FileHandle.standardInput.readDataToEndOfFile()
    guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Double,
          let height = properties[kCGImagePropertyPixelHeight] as? Double,
          width > 0, height > 0 else {
        throw ReaderError.invalidImage
    }
    guard width * height <= 36_000_000 else {
        throw ReaderError.excessiveResolution
    }
    let orientationValue = properties[kCGImagePropertyOrientation] as? UInt32 ?? 1
    let orientation = CGImagePropertyOrientation(rawValue: orientationValue) ?? .up
    let text = VNRecognizeTextRequest()
    text.recognitionLevel = .accurate
    text.usesLanguageCorrection = false
    let barcode = VNDetectBarcodesRequest()
    let start = DispatchTime.now().uptimeNanoseconds
    try VNImageRequestHandler(data: bytes, orientation: orientation).perform([barcode, text])
    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000

    let barcodes = (barcode.results ?? []).prefix(16).compactMap { observation -> Candidate? in
        guard let value = observation.payloadStringValue else { return nil }
        return Candidate(kind: "barcode", value: String(value.prefix(120)), confidence: observation.confidence)
    }
    let words = (text.results ?? []).prefix(24).compactMap { observation -> Candidate? in
        guard let top = observation.topCandidates(1).first else { return nil }
        return Candidate(kind: "text", value: String(top.string.prefix(120)), confidence: top.confidence)
    }
    let reading = Reading(candidates: barcodes + words, elapsedMs: elapsed)
    let encoded = try JSONEncoder().encode(reading)
    FileHandle.standardOutput.write(encoded)
} catch {
    FileHandle.standardError.write(Data("Vision could not read the image: \(error)\n".utf8))
    exit(EXIT_FAILURE)
}
