import { describe, expect, test } from "bun:test";
import {
  classifyPreviewResource,
  isSecretPreviewKey,
  maskPreviewCredentials,
  previewResourceLabel,
  sortPreviewResources,
  summarizePreviewServices,
  type PreviewService,
} from "./preview";

const noPaths = () => false;

describe("credential masking", () => {
  test("masks the password in a connection URL but keeps everything identifying", () => {
    expect(maskPreviewCredentials("postgres://postgres:hunter2@127.0.0.1:5432/preview_x")).toBe(
      "postgres://postgres:***@127.0.0.1:5432/preview_x",
    );
  });

  test("leaves a URL without credentials byte-identical", () => {
    expect(maskPreviewCredentials("redis://localhost:6379/10")).toBe("redis://localhost:6379/10");
  });

  test("leaves a non-URL untouched", () => {
    expect(maskPreviewCredentials("preview_feat_x")).toBe("preview_feat_x");
  });

  test.each([
    "DATABASE_PASSWORD",
    "RESEND_API_KEY",
    "JWT_SECRET",
    "GITHUB_TOKEN",
    "SLACK_WEBHOOK_URL",
  ])("%s is recognized as a secret key", (key) => {
    expect(isSecretPreviewKey(key)).toBe(true);
  });

  test.each(["DATABASE_URL", "API_PORT", "CLICKHOUSE_DATABASE", "KEYCLOAK_HOST"])(
    "%s is not treated as a secret",
    (key) => {
      expect(isSecretPreviewKey(key)).toBe(false);
    },
  );

  test("a bare secret never reaches the label", () => {
    // The regression that motivated this: `.env.preview` carries literal
    // passwords, and URL masking alone lets them through.
    expect(previewResourceLabel("DATABASE_PASSWORD", "makeideashappen")).toBe("***");
  });

  test("the full secret is still carried for copy/reveal", () => {
    const resource = classifyPreviewResource("DATABASE_PASSWORD", "makeideashappen", noPaths);
    expect(resource.label).toBe("***");
    expect(resource.value).toBe("makeideashappen");
  });

  test("an empty secret renders empty rather than masked", () => {
    expect(previewResourceLabel("CLICKHOUSE_PASSWORD", "")).toBe("");
  });
});

describe("resource classification", () => {
  test.each([
    ["DATABASE_URL", "postgresql://u@h:5432/db", "postgres"],
    ["DATABASE_URL", "postgres://u@h:5432/db", "postgres"],
    ["REDIS_URL", "redis://localhost:6379/10", "redis"],
    ["MONGO_URL", "mongodb+srv://h/db", "mongodb"],
    ["API_BASE_URL", "http://localhost:8009", "url"],
  ] as const)("%s %s classifies as %s", (key, value, kind) => {
    expect(classifyPreviewResource(key, value, noPaths).kind).toBe(kind);
  });

  test("a bare PORT is a port, not an anonymous value", () => {
    expect(classifyPreviewResource("PORT", "20000", noPaths).kind).toBe("port");
    expect(classifyPreviewResource("API_PORT", "8009", noPaths).kind).toBe("port");
  });

  test("an integer under a non-port key is not linkified as a port", () => {
    expect(classifyPreviewResource("APPLICATION_REDIS_DB", "6", noPaths).kind).toBe("value");
  });

  test("an absolute path counts only when it exists on disk", () => {
    expect(classifyPreviewResource("DATA_DIR", "/var/data/x", () => true).kind).toBe("path");
    expect(classifyPreviewResource("DATA_DIR", "/var/data/x", noPaths).kind).toBe("value");
  });

  test("an existing .db file is sqlite rather than a bare path", () => {
    expect(classifyPreviewResource("DB_FILE", "/tmp/app.db", () => true).kind).toBe("sqlite");
  });

  test("ordering puts stores before ports and noise last", () => {
    const sorted = sortPreviewResources([
      classifyPreviewResource("PREVIEW_ID", "abc", noPaths),
      classifyPreviewResource("API_PORT", "8009", noPaths),
      classifyPreviewResource("DATABASE_URL", "postgres://h/db", noPaths),
    ]);
    expect(sorted.map((resource) => resource.kind)).toEqual(["postgres", "port", "value"]);
  });
});

describe("service summary", () => {
  const service = (name: string, status: PreviewService["status"]): PreviewService => ({
    name,
    status,
    checkedAt: "2026-09-03T00:00:00.000Z",
  });

  test("counts only running services as up", () => {
    expect(
      summarizePreviewServices([
        service("api", "running"),
        service("web", "running"),
        service("worker", "not_started"),
        service("consumer", "dead"),
      ]),
    ).toEqual({ up: 2, total: 4 });
  });

  test("a stack whose async group was never launched is not reported as fully up", () => {
    // The scenario this whole distinction exists for: `overmind -l lean` starts
    // 3 of 11, and collapsing not_started into anything else renders 3/3 green.
    const services = [
      service("api", "running"),
      service("web", "running"),
      service("renderer", "running"),
      ...["worker-priority", "worker-background", "scheduler", "consumer", "outbox"].map((name) =>
        service(name, "not_started"),
      ),
    ];
    const summary = summarizePreviewServices(services);
    expect(summary).toEqual({ up: 3, total: 8 });
    expect(summary.up).toBeLessThan(summary.total);
  });
});

describe("credential-bearing URLs without a password", () => {
  test.each([
    ["https://abc123@sentry.io/42", "https://***@sentry.io/42"],
    ["https://ghp_tok@github.com/o/r.git", "https://***@github.com/o/r.git"],
  ])("masks userinfo that IS the secret: %s", (input, expected) => {
    // No colon, so a user:password-only rule leaves the token in the clear.
    expect(maskPreviewCredentials(input)).toBe(expected);
  });

  test("keeps the username when there is a separate password", () => {
    expect(maskPreviewCredentials("postgres://alice:pw@h/db")).toBe("postgres://alice:***@h/db");
  });

  test("leaves a URL with no userinfo alone", () => {
    expect(maskPreviewCredentials("https://sentry.io/42")).toBe("https://sentry.io/42");
  });
});
