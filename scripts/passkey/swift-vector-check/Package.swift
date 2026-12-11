// swift-tools-version:5.9
import PackageDescription
let package = Package(
  name: "VectorCheck",
  platforms: [.macOS(.v11)],
  dependencies: [.package(url: "https://github.com/apple/swift-crypto.git", from: "3.0.0")],
  targets: [
    .executableTarget(name: "VectorCheck", dependencies: [.product(name: "Crypto", package: "swift-crypto")]),
  ])
