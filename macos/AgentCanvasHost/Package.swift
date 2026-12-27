// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AgentCanvasHost",
    platforms: [.macOS(.v26)],
    dependencies: [
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.9.2"),
    ],
    targets: [
        .executableTarget(
            name: "AgentCanvasHost",
            dependencies: [
                .product(name: "Sparkle", package: "Sparkle"),
            ],
            path: "Sources/AgentCanvasHost",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "AgentCanvasHostTests",
            dependencies: ["AgentCanvasHost"],
            path: "Tests/AgentCanvasHostTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
