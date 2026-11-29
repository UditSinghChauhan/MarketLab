import { describe, expect, it } from "vitest";

import { applicationName, renderVariables } from "./identity.js";

describe("applicationName", () => {
  it("names the instance and the first 7 characters of its commit", () => {
    expect(
      applicationName(
        {
          RENDER_INSTANCE_ID: "srv-dc639kec6qcc73av5g60-2zcfw",
          RENDER_GIT_COMMIT: "fa0a4bc1a64f242b",
        },
        "ignored",
      ),
    ).toBe("marketlab/srv-dc639kec6qcc73av5g60-2zcfw/fa0a4bc");
  });

  it("falls back to the host name and 'dev'", () => {
    expect(applicationName({}, "laptop")).toBe("marketlab/laptop/dev");
  });

  it("fits PostgreSQL's 63-byte limit by shortening the instance, keeping its end and the commit", () => {
    const name = applicationName(
      { RENDER_GIT_COMMIT: "fa0a4bc1a64f" },
      "srv-dc639kec6qcc73av5g60-hibernate-6b4d49db9-2zcfw",
    );
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
    expect(name).toMatch(/^marketlab\/.+-6b4d49db9-2zcfw\/fa0a4bc$/);
  });

  it("keeps only characters PostgreSQL shows as they are", () => {
    expect(applicationName({ RENDER_INSTANCE_ID: "a b/é" }, "x")).toBe("marketlab/a_b__/dev");
  });
});

describe("renderVariables", () => {
  it("lists the names of the RENDER_* variables that are set, never their values", () => {
    expect(
      renderVariables({
        RENDER_GIT_COMMIT: "abc",
        RENDER: "true",
        RENDER_INSTANCE_ID: "",
        PATH: "/bin",
      }),
    ).toBe("RENDER,RENDER_GIT_COMMIT");
  });
});
