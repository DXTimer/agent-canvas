# Derivative processor tool boundary

The processors in this directory use only Node's standard library for bounded,
non-active inspection (raster headers, UTF-8 text, JSON/CSV samples, and
directory manifests). No parser output is rendered in the daemon or control
origin.

Active, complex, or container formats are `bounded_process` processors. They
must call the derivative service's `runSandboxedProcess` boundary and require a
deployment-provisioned absolute executable in `configuration.tools`; processor
code never searches `PATH` or invokes a shell. The approved executable names
are `magick`/`convert`, `rsvg-convert`, Poppler's `pdfinfo` and `pdftotext`,
`ffprobe`, LibreOffice/`soffice`, `unzip`, and `bsdtar`.

Packaging choices are intentionally explicit rather than npm dependencies:

- ImageMagick (`magick`) is Apache-2.0; deploy a current policy-patched build.
- librsvg (`rsvg-convert`) is LGPL-2.1-or-later; deploy it as a separate
  sandboxed executable.
- Poppler utilities (`pdfinfo`, `pdftotext`, and `pdftoppm`) are GPL-2.0-or-later; use them only where their license is
  compatible with the daemon distribution, or replace them with an approved
  packaged equivalent.
- FFmpeg/ffprobe is LGPL/GPL depending on build flags; ship only a documented
  compatible build.
- LibreOffice is MPL-2.0; `unzip`/libarchive licensing is platform dependent.

The deployment manifest must pin executable version and digest, and acceptance
must exercise the actual packaged sandbox on each supported OS. These unit
tests only exercise bounded safe parsers and the sandbox boundary; they are not
proof of hostile-corpus or provider/harness behavior.

The daemon accepts packaged paths only from deployment-owned environment
variables, never from the derivation HTTP request. Each path must have a
matching `*_SHA256` variable; startup rejects malformed digests and execution
quarantines a tool whose current bytes do not match the pin:

- `AGENT_CANVAS_DERIVATIVE_RASTERIZER`
- `AGENT_CANVAS_DERIVATIVE_SVG_RASTERIZER`
- `AGENT_CANVAS_DERIVATIVE_PDF_TEXT`
- `AGENT_CANVAS_DERIVATIVE_PDF_INFO`
- `AGENT_CANVAS_DERIVATIVE_PDF_RENDERER`
- `AGENT_CANVAS_DERIVATIVE_OFFICE_CONVERTER`
- `AGENT_CANVAS_DERIVATIVE_MEDIA_PROBE`
- `AGENT_CANVAS_DERIVATIVE_MEDIA_RENDERER`
- `AGENT_CANVAS_DERIVATIVE_ARCHIVE_ZIP_INVENTORY`
- `AGENT_CANVAS_DERIVATIVE_ARCHIVE_TAR_INVENTORY`

For example, `AGENT_CANVAS_DERIVATIVE_PDF_TEXT` is paired with
`AGENT_CANVAS_DERIVATIVE_PDF_TEXT_SHA256`. If either half is missing, that
processor remains unavailable and the original stays download-only.
