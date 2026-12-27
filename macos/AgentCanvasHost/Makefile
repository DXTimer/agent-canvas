.PHONY: generate resolve build run test lint verify clean archive release help

VERSION ?= 0.1.0
BUILD_NUMBER ?= 1
PROJECT = AgentCanvasHost.xcodeproj
SCHEME = AgentCanvasHost

generate: ## Regenerate the ignored Xcode project.
	xcodegen generate

resolve: generate ## Resolve Swift package dependencies.
	xcodebuild -resolvePackageDependencies -project "$(PROJECT)" -scheme "$(SCHEME)"

build: generate ## Build a Debug app.
	xcodebuild build -project "$(PROJECT)" -scheme "$(SCHEME)" -configuration Debug

run: build ## Launch the Debug app.
	@open "$$(xcodebuild -project "$(PROJECT)" -scheme "$(SCHEME)" -configuration Debug -showBuildSettings 2>/dev/null | awk '/BUILT_PRODUCTS_DIR/ {print $$3; exit}')/Agent Canvas Host.app"

test: generate ## Run unit and integration tests.
	xcodebuild test -project "$(PROJECT)" -scheme AgentCanvasHostTests -configuration Debug

lint: ## Run SwiftLint in strict mode.
	swiftlint lint --strict --config .swiftlint.yml

verify: lint test build ## Run all local quality gates.

clean: ## Remove generated and derived build products.
	rm -rf .build/release-app
	xcodebuild clean -project "$(PROJECT)" -scheme "$(SCHEME)" 2>/dev/null || true
	rm -rf "$$HOME/Library/Developer/Xcode/DerivedData/AgentCanvasHost-"*

archive: ## Build and export a signed release app.
	./scripts/build-and-notarize.sh "$(VERSION)" "$(BUILD_NUMBER)"

release: archive ## Alias for the signed/notarized release pipeline.

help: ## Show available targets.
	@awk 'BEGIN {FS = ":.*## "}; /^[a-zA-Z_-]+:.*## / {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}' "$(MAKEFILE_LIST)"
