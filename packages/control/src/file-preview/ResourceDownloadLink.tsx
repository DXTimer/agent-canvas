import { useEffect, useRef, useState, type ReactNode } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Link } from "@astryxdesign/core/Link";
import { VStack } from "@astryxdesign/core/Stack";
import { isDesktop, platform } from "../platform";

export function ResourceDownloadLink({
  href,
  fileName,
  label,
  children,
}: {
  href: string;
  fileName: string;
  label: string;
  children: ReactNode;
}) {
  const active = useRef<AbortController | null>(null);
  const [request, setRequest] = useState({ href, busy: false, error: "" });
  const busy = request.href === href && request.busy;
  const error = request.href === href ? request.error : "";
  useEffect(() => () => active.current?.abort(), [href]);
  return (
    <VStack gap={2}>
      <Link
        aria-label={busy ? `Preparing ${fileName}` : label}
        aria-busy={busy}
        download={fileName}
        href={href}
        isDisabled={busy}
        onClick={(event) => {
          if (!isDesktop()) return;
          event.preventDefault();
          if (active.current && !active.current.signal.aborted) return;
          const controller = new AbortController();
          active.current = controller;
          setRequest({ href, busy: true, error: "" });
          void platform
            .downloadResource(href, fileName, controller.signal)
            .catch((failure: unknown) => {
              if (!controller.signal.aborted)
                setRequest({
                  href,
                  busy: false,
                  error:
                    failure instanceof Error
                      ? failure.message
                      : "The file could not be downloaded. Try again.",
                });
            })
            .finally(() => {
              if (active.current === controller) active.current = null;
              if (!controller.signal.aborted)
                setRequest((current) => ({ ...current, busy: false }));
            });
        }}
      >
        {busy ? "Preparing download…" : children}
      </Link>
      {error && <Banner status="error" title="Download failed" description={error} />}
    </VStack>
  );
}
