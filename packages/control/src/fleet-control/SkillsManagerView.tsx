import { useCallback, useEffect, useRef, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { jsonRequest, jsonRequestStatus } from "../data/client-request";

type Host = { value: string; label: string };
type Picker = {
  directory: boolean;
  multiple: boolean;
  resolve(value: string | string[] | null): void;
};
type Directory = {
  path: string;
  parent: string;
  entries: Array<{ name: string; path: string; directory: boolean }>;
};
export function SkillsManagerView({ hosts, onChanged }: { hosts: Host[]; onChanged?: () => void }) {
  const [host, setHost] = useState(
    () =>
      (typeof location !== "undefined"
        ? new URL(location.href).searchParams.get("skillsHost")
        : null) ??
      hosts[0]?.value ??
      "",
  );
  const currentHost = useRef(host);
  currentHost.current = host;
  useEffect(() => {
    if (!host && hosts[0]) setHost(hosts[0].value);
  }, [host, hosts]);
  const selected = hosts.find((candidate) => candidate.value === host);
  const frame = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState("");
  const offline = useRef(false);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [path, setPath] = useState("");
  const [directory, setDirectory] = useState<Directory | null>(null);
  const browseSequence = useRef(0);
  const [pickError, setPickError] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [legacy, setLegacy] = useState<{
    skills: Array<{ id: string; name: string; path: string; differentContent?: boolean }>;
    revision: string;
  }>({ skills: [], revision: "" });
  const [reviewLegacy, setReviewLegacy] = useState(false);
  const [legacyDocument, setLegacyDocument] = useState<{
    id: string;
    name: string;
    file: string;
    files: string[];
    content: string;
  } | null>(null);
  const [migrationError, setMigrationError] = useState("");
  const [adopting, setAdopting] = useState(false);
  const pickerRef = useRef<Picker | null>(null);
  pickerRef.current = picker;
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  const selectedId = selected?.value;
  const call = useCallback(
    (command: string, args: Record<string, unknown> = {}) =>
      jsonRequest<unknown>(`/api/skills-manager/hosts/${encodeURIComponent(host)}/invoke`, {
        method: "POST",
        body: JSON.stringify({ command, args }),
      }),
    [host],
  );
  const browse = useCallback(
    async function browse(path: string, files = !pickerRef.current?.directory) {
      const request = ++browseSequence.current;
      setPickError("");
      try {
        const data = (await call("__browse", { path, files })) as Directory;
        if (currentHost.current !== host || request !== browseSequence.current) return;
        setDirectory(data);
        setPath(data.path);
      } catch (error) {
        setPickError(error instanceof Error ? error.message : String(error));
      }
    },
    [call, host],
  );
  useEffect(() => {
    let active = true;
    offline.current = false;
    setError("");
    setDirectory(null);
    setPicked([]);
    setLegacy({ skills: [], revision: "" });
    setReviewLegacy(false);
    setLegacyDocument(null);
    if (selectedId)
      void call("__legacy_preview")
        .then((value) => {
          if (active) setLegacy(value as typeof legacy);
        })
        .catch(() => {});
    pickerRef.current?.resolve(null);
    setPicker(null);
    const url = new URL(location.href);
    if (host) url.searchParams.set("skillsHost", host);
    history.replaceState(null, "", url);
    const onMessage = async (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (
        !target ||
        event.source !== target ||
        event.origin !== location.origin ||
        event.data?.type !== "skills-manager:invoke"
      )
        return;
      const { id, command, args } = event.data;
      if (typeof id !== "string" || typeof command !== "string") return;
      const reply = (result: { value?: unknown; error?: string }) => {
        if (currentHost.current !== host || frame.current?.contentWindow !== target) return;
        target.postMessage({ type: "skills-manager:reply", id, ...result }, location.origin);
      };
      try {
        if (!selectedId || offline.current)
          throw new Error("Reconnect the selected host before continuing.");
        let value: unknown;
        if (command === "@confirm") {
          value = window.confirm(String(args.message ?? ""));
        } else if (command === "@dialog") {
          value = await new Promise((resolve) => {
            setPicked([]);
            setPicker({ directory: !!args.directory, multiple: !!args.multiple, resolve });
            void browse(
              typeof args.defaultPath === "string" ? args.defaultPath : "",
              !args.directory,
            );
          });
        } else if (["app_exit", "restart_app", "hide_to_tray"].includes(command)) {
          throw new Error(
            "Use Agent Canvas’s main controls to close, restart, or hide the application.",
          );
        } else if (command === "@clipboard") {
          await navigator.clipboard.writeText(String(args.text ?? ""));
        } else if (command === "@open-url") {
          const url = new URL(String(args.url));
          if (!["http:", "https:"].includes(url.protocol)) throw new Error("Unsupported link.");
          window.open(url.href, "_blank", "noopener,noreferrer");
        } else if (
          command === "@open-path" ||
          command === "open_central_repo_folder" ||
          command === "reveal_project_folder"
        ) {
          let target = String(args.path ?? "");
          if (command === "open_central_repo_folder")
            target = String(await call("get_central_repo_path"));
          if (command === "reveal_project_folder") {
            const projects = (await call("get_projects")) as Array<{ id: string; path: string }>;
            target = projects.find((p) => p.id === args.projectId)?.path ?? "";
          }
          value = await new Promise((resolve) => {
            setPicked([]);
            setPicker({ directory: true, multiple: false, resolve });
            void browse(target, false);
          });
        } else value = await call(command, args);
        if (command === "export_logs_zip") {
          const download = (value as { download?: { base64: string; name: string } }).download;
          if (download) {
            const data = Uint8Array.from(atob(download.base64), (c) => c.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([data], { type: "application/zip" }));
            const link = document.createElement("a");
            link.href = url;
            link.download = download.name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }
        }
        if (
          command === "get_managed_skills" ||
          !/^(get_|check_|__|@|log_|fetch_|search_)/.test(command)
        )
          changedRef.current?.();
        reply({ value });
      } catch (failure) {
        if (currentHost.current !== host || frame.current?.contentWindow !== target) return;
        const message = failure instanceof Error ? failure.message : String(failure);
        if (
          [502, 503, 504].includes(jsonRequestStatus(failure) ?? 0) ||
          failure instanceof TypeError
        ) {
          offline.current = true;
          setError(message);
        }
        reply({ error: message });
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      active = false;
      window.removeEventListener("message", onMessage);
      pickerRef.current?.resolve(null);
    };
  }, [host, selectedId, browse, call]);
  async function retry() {
    try {
      await call("__capabilities");
      offline.current = false;
      setError("");
      frame.current?.contentWindow?.postMessage(
        { type: "skills-manager:reconnected" },
        location.origin,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  function choose(value: string | string[] | null) {
    pickerRef.current?.resolve(
      typeof value === "string" && pickerRef.current.multiple ? [value] : value,
    );
    setPicker(null);
  }
  async function chooseDirectory() {
    try {
      const value = (await call("__browse", { path, files: false })) as Directory;
      if (currentHost.current === host) choose(value.path);
    } catch (e) {
      setPickError(e instanceof Error ? e.message : String(e));
    }
  }
  async function previewLegacy(id: string, file = "SKILL.md") {
    try {
      const doc = (await call("__legacy_document", { assetId: id, file })) as Omit<
        NonNullable<typeof legacyDocument>,
        "id"
      >;
      if (currentHost.current === host) setLegacyDocument({ ...doc, id });
    } catch (e) {
      setMigrationError(e instanceof Error ? e.message : String(e));
    }
  }
  async function adopt() {
    setAdopting(true);
    setMigrationError("");
    try {
      await call("__adopt_legacy", { revision: legacy.revision });
      if (currentHost.current !== host) return;
      setLegacy({ skills: [], revision: "" });
      setReviewLegacy(false);
      setLegacyDocument(null);
      onChanged?.();
      frame.current?.contentWindow?.postMessage(
        { type: "skills-manager:reconnected" },
        location.origin,
      );
    } catch (e) {
      if (currentHost.current !== host) return;
      setMigrationError(e instanceof Error ? e.message : String(e));
      try {
        setLegacy((await call("__legacy_preview")) as typeof legacy);
      } catch {
        /* Keep the last review visible while the host is unavailable. */
      }
    } finally {
      setAdopting(false);
    }
  }
  function pick(entry: Directory["entries"][number]) {
    if (entry.directory) {
      void browse(entry.path);
      return;
    }
    if (!picker?.multiple) {
      choose(entry.path);
      return;
    }
    setPicked((current) =>
      current.includes(entry.path)
        ? current.filter((p) => p !== entry.path)
        : [...current, entry.path],
    );
  }
  return (
    <VStack height="100%" gap={0}>
      <HStack gap={3} paddingInline={4} paddingBlock={3} vAlign="center" wrap="wrap">
        <Selector label="Skills host" value={host} options={hosts} onChange={setHost} width={240} />
        <Text type="supporting">Skill operations apply to this host.</Text>
      </HStack>
      {!!legacy.skills.length && (
        <Banner
          container="section"
          status="info"
          title="Existing Agent Canvas skills"
          description="Review these Library assets before moving their canonical source into Skills Manager."
          endContent={<Button label="Review import" onClick={() => setReviewLegacy(true)} />}
        />
      )}
      {(!selected || error) && (
        <Banner
          container="section"
          status="error"
          title={selected ? `${selected.label} is unavailable` : "Choose an available host"}
          description={error || "The selected host is no longer in your fleet."}
          endContent={selected ? <Button label="Retry connection" onClick={retry} /> : undefined}
        />
      )}
      <StackItem size="fill">
        <iframe
          key={host}
          ref={frame}
          title={`Skills Manager · ${selected?.label ?? host}`}
          src="/skills-manager/my-skills"
          hidden={!selected || !!error}
          style={{ width: "100%", height: "100%", borderStyle: "none" }}
        />
      </StackItem>
      <Dialog
        isOpen={!!picker}
        onOpenChange={(open) => {
          if (!open) choose(null);
        }}
        width={640}
        purpose="form"
      >
        <Layout
          header={
            <DialogHeader
              title={`Choose ${picker?.directory ? "a directory" : "a file"} on ${selected?.label}`}
              onOpenChange={() => choose(null)}
            />
          }
          content={
            <LayoutContent padding={4} isScrollable>
              <VStack gap={3}>
                {" "}
                <HStack gap={2} vAlign="end">
                  <StackItem size="fill">
                    <TextInput label="Host path" value={path} onChange={setPath} width="100%" />
                  </StackItem>
                  <Button label="Go" onClick={() => void browse(path)} />
                </HStack>
                {pickError && (
                  <Banner
                    status="error"
                    title="Could not open this location"
                    description={pickError}
                  />
                )}
                <VStack height="40vh" isScrollable>
                  <List header="Host files" hasDividers density="compact">
                    {directory && (
                      <ListItem
                        label="Parent directory"
                        onClick={() => void browse(directory.parent)}
                      />
                    )}{" "}
                    {directory?.entries.map((entry) => (
                      <ListItem
                        key={entry.path}
                        label={entry.name}
                        description={
                          entry.directory
                            ? "Directory"
                            : picked.includes(entry.path)
                              ? "Selected"
                              : "File"
                        }
                        onClick={() => pick(entry)}
                      />
                    ))}
                  </List>
                </VStack>
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <VStack padding={4}>
                {" "}
                <HStack gap={2}>
                  <StackItem size="fill" />
                  <Button label="Cancel" variant="ghost" onClick={() => choose(null)} />
                  {picker?.multiple && !picker.directory && (
                    <Button
                      label={`Choose ${picked.length} files`}
                      isDisabled={!picked.length}
                      variant="primary"
                      onClick={() => choose(picked)}
                    />
                  )}{" "}
                  {picker?.directory && (
                    <Button
                      label="Choose directory"
                      variant="primary"
                      onClick={() => void chooseDirectory()}
                    />
                  )}
                </HStack>
              </VStack>
            </LayoutFooter>
          }
        />
      </Dialog>
      <Dialog isOpen={reviewLegacy} onOpenChange={setReviewLegacy} width={640} purpose="form">
        <Layout
          header={
            <DialogHeader title="Import existing Library skills" onOpenChange={setReviewLegacy} />
          }
          content={
            <LayoutContent padding={4} isScrollable>
              <VStack gap={3}>
                {" "}
                <Text>
                  These existing managed copies will be imported into Skills Manager on{" "}
                  {selected?.label}. Session and preset references are retained. Original files and
                  a metadata backup remain available for recovery. Same-name sources with different
                  files remain separate. Unmanaged agent files will stay where they are.
                </Text>
                <List header="Existing Library sources" hasDividers>
                  {legacy.skills.map((skill) => (
                    <ListItem
                      key={skill.id}
                      label={skill.name}
                      description={`${skill.differentContent ? "Same name, different files · " : ""}${skill.path}`}
                      endContent={
                        <Button
                          label="Preview"
                          variant="ghost"
                          onClick={() => void previewLegacy(skill.id)}
                        />
                      }
                    />
                  ))}
                </List>
                {legacyDocument && (
                  <VStack gap={2}>
                    <Selector
                      label={`${legacyDocument.name} files`}
                      value={legacyDocument.file}
                      options={legacyDocument.files.map((file) => ({ value: file, label: file }))}
                      onChange={(file) => void previewLegacy(legacyDocument.id, file)}
                    />
                    <Text style={{ whiteSpace: "pre-wrap" }}>{legacyDocument.content}</Text>
                  </VStack>
                )}
                {migrationError && (
                  <Banner
                    status="error"
                    title="Import needs attention"
                    description={migrationError}
                  />
                )}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <VStack padding={4}>
                {" "}
                <HStack gap={2}>
                  <StackItem size="fill" />
                  <Button
                    label="Cancel"
                    variant="ghost"
                    onClick={() => setReviewLegacy(false)}
                    isDisabled={adopting}
                  />
                  <Button
                    label={adopting ? "Importing…" : "Import these skills"}
                    variant="primary"
                    isDisabled={adopting}
                    onClick={() => void adopt()}
                  />
                </HStack>
              </VStack>
            </LayoutFooter>
          }
        />
      </Dialog>
    </VStack>
  );
}
