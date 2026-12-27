import fs from "fs";
import { IncomingMessage, ServerResponse } from "http";
import { Socket } from "net";
import * as shell from "../src/shell";
import { CommandError } from "../src/shell";
import * as wakeManager from "../src/wakeManager";
import {
  DEFAULT_CHECK_INTERVAL_MS,
  checkIdleServices,
  startIdleShutdownChecker,
  stopService,
} from "../src/idleShutdown";
import { getLastAccess, touchLastAccess } from "../src/lastAccess";
import { hasInFlightUploads, trackUpload } from "../src/uploadActivity";
import { makeTempDir, mockConsole, useTempStateDir } from "./helpers";

jest.mock("../src/shell", () => ({
  ...jest.requireActual("../src/shell"),
  runShell: jest.fn(),
}));
jest.mock("../src/wakeManager", () => ({ getWakeStatus: jest.fn() }));
const runShell = shell.runShell as jest.MockedFunction<typeof shell.runShell>;
const getWakeStatus = wakeManager.getWakeStatus as jest.MockedFunction<
  typeof wakeManager.getWakeStatus
>;
const ok = { stdout: "", stderr: "" };

const console = mockConsole();
useTempStateDir();

let composeDir: string;
beforeEach(() => {
  composeDir = makeTempDir("compose-");
  getWakeStatus.mockReturnValue({ state: "idle" });
  runShell.mockResolvedValue(ok);
});
afterEach(() => {
  fs.rmSync(composeDir, { recursive: true, force: true });
  jest.useRealTimers();
});

describe("startIdleShutdownChecker", () => {
  it("is disabled without a positive idleThreshold", () => {
    for (const threshold of [undefined, 0, -5, NaN, "3" as unknown as number]) {
      expect(startIdleShutdownChecker({}, threshold)).toBeNull();
    }
    expect(console.log).toHaveBeenCalledTimes(5);
    expect(console.log).toHaveBeenCalledWith(
      "Idle shutdown disabled (no idleThreshold in config.json)",
    );
  });

  it("checks on an interval that does not keep the process alive", async () => {
    jest.useFakeTimers();
    const services = { app: { route: "app", composeDir } };
    touchLastAccess("app", Date.now() - 20_000);
    const timer = startIdleShutdownChecker(services, 10);
    expect(timer).not.toBeNull();
    expect(timer!.hasRef()).toBe(false);
    expect(runShell).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(DEFAULT_CHECK_INTERVAL_MS);
    expect(runShell).toHaveBeenCalledWith("docker compose stop", composeDir);
    clearInterval(timer!);
  });

  it("accepts a custom interval", async () => {
    jest.useFakeTimers();
    touchLastAccess("app", Date.now() - 20_000);
    const timer = startIdleShutdownChecker({ app: { route: "app", composeDir } }, 10, 1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(runShell).toHaveBeenCalledTimes(1);
    clearInterval(timer!);
  });
});

describe("checkIdleServices", () => {
  const now = 1_000_000_000;

  it("defers a busy service and retries on the next pass", async () => {
    const lastAccess = now - 20_000;
    touchLastAccess("app", lastAccess);
    const services = { app: { route: "app", composeDir, canStopCommand: "./can-stop.sh" } };
    runShell.mockRejectedValueOnce(new CommandError("busy", ""));
    await checkIdleServices(services, 10, now);
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(runShell).toHaveBeenCalledWith("./can-stop.sh", composeDir, 10_000);
    expect(getLastAccess("app")).toBe(lastAccess);
    expect(console.log).not.toHaveBeenCalledWith("Stopped idle service: app");

    await checkIdleServices(services, 10, now + 1_000);
    expect(runShell).toHaveBeenLastCalledWith("docker compose stop", composeDir);
  });

  it("continues running when new traffic arrives during the guard", async () => {
    touchLastAccess("app", now - 20_000);
    const services = {
      app: { route: "app", stopCommand: "./stop.sh", canStopCommand: "./can-stop.sh" },
    };
    runShell.mockImplementationOnce(async () => {
      touchLastAccess("app", now);
      return ok;
    });
    await checkIdleServices(services, 10, now);
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(runShell).toHaveBeenCalledWith("./can-stop.sh", undefined, 10_000);
  });

  it("skips services exempt from idle shutdown", async () => {
    touchLastAccess("keep", now - 1_000_000);
    await checkIdleServices({ keep: { route: "keep", composeDir, autoOff: false } }, 10, now);
    expect(runShell).not.toHaveBeenCalled();
  });

  it("never stops a service that is mid-wake", async () => {
    getWakeStatus.mockReturnValue({ state: "starting", startedAt: now });
    touchLastAccess("app", now - 1_000_000);
    await checkIdleServices({ app: { route: "app", composeDir } }, 10, now);
    expect(runShell).not.toHaveBeenCalled();
  });

  it("starts the idle clock for services without a timestamp", async () => {
    await checkIdleServices({ app: { route: "app", composeDir } }, 10, now);
    expect(getLastAccess("app")).toBe(now);
    expect(runShell).not.toHaveBeenCalled();
  });

  it("stops only the services idle for longer than the threshold", async () => {
    touchLastAccess("fresh", now - 9_000);
    touchLastAccess("stale", now - 11_000);
    const staleDir = makeTempDir("stale-");
    await checkIdleServices(
      { fresh: { route: "fresh", composeDir }, stale: { route: "stale", composeDir: staleDir } },
      10,
      now,
    );
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(runShell).toHaveBeenCalledWith("docker compose stop", staleDir);
    expect(console.log).toHaveBeenCalledWith("Stopped idle service: stale");
    fs.rmSync(staleDir, { recursive: true, force: true });
  });
});

describe("stopService", () => {
  const upload = () => {
    const req = new IncomingMessage(new Socket());
    req.headers["transfer-encoding"] = "chunked";
    return { req, res: new ServerResponse(req) };
  };

  it("keeps a progressing upload and disconnects it when progress stops", async () => {
    jest.useFakeTimers();
    const pending = upload();
    const disconnect = jest.spyOn(pending.res, "destroy").mockImplementation(() => {
      pending.res.emit("close");
      return pending.res;
    });
    expect(trackUpload("app", pending.req, pending.res, 1000)).toBe(true);
    for (let i = 0; i < 3; i++) {
      jest.advanceTimersByTime(900);
      expect(disconnect).not.toHaveBeenCalled();
      pending.req.emit("data", Buffer.from("progress"));
    }

    await stopService({ route: "app", composeDir });
    expect(runShell).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(hasInFlightUploads("app")).toBe(false);
    await stopService({ route: "app", composeDir });
    expect(runShell).toHaveBeenCalledWith("docker compose stop", composeDir);
  });

  it("waits for concurrent uploads, including a client abort", async () => {
    const first = upload();
    const second = upload();
    const service = { route: "app", composeDir, canStopCommand: "./can-stop.sh" };
    expect(trackUpload("app", first.req, first.res)).toBe(true);
    expect(trackUpload("app", second.req, second.res)).toBe(true);
    await stopService(service);
    expect(runShell).not.toHaveBeenCalled();

    first.res.emit("finish");
    first.res.emit("close");
    await stopService(service);
    expect(runShell).not.toHaveBeenCalled();

    second.res.emit("close");
    await stopService(service);
    expect(runShell).toHaveBeenLastCalledWith("docker compose stop", composeDir);
  });

  it("rechecks for an upload that starts while the external guard runs", async () => {
    const pending = upload();
    runShell.mockImplementationOnce(async () => {
      expect(trackUpload("app", pending.req, pending.res)).toBe(true);
      return ok;
    });
    await stopService({ route: "app", composeDir, canStopCommand: "./can-stop.sh" });
    expect(runShell).toHaveBeenCalledTimes(1);
    pending.res.emit("close");
  });

  it("asks new uploads to retry once a stop is committed", async () => {
    const pending = upload();
    const writeHead = jest.spyOn(pending.res, "writeHead");
    let release!: () => void;
    runShell.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(ok);
        }),
    );
    const stop = stopService({ route: "app", composeDir });
    try {
      expect(trackUpload("app", pending.req, pending.res)).toBe(false);
      expect(writeHead).toHaveBeenCalledWith(503, { "Retry-After": "5" });
    } finally {
      release();
      await stop;
    }

    const retry = upload();
    expect(trackUpload("app", retry.req, retry.res)).toBe(true);
    retry.res.emit("finish");
  });

  it("refuses services with nothing to run", async () => {
    await stopService({ route: "app" });
    expect(console.error).toHaveBeenCalledWith(
      "Cannot stop idle service app: no composeDir or stopCommand set",
    );
    expect(runShell).not.toHaveBeenCalled();
  });

  it("refuses when the compose directory is missing", async () => {
    await stopService({ route: "app", composeDir: "/gone", stopCommand: "echo" });
    expect(console.error).toHaveBeenCalledWith(
      "Cannot stop idle service app: compose directory not found: /gone",
    );
    expect(runShell).not.toHaveBeenCalled();
  });

  it("stops via docker compose and resets the idle timer", async () => {
    await stopService({ route: "app", composeDir });
    expect(runShell).toHaveBeenCalledWith("docker compose stop", composeDir);
    expect(console.log).toHaveBeenCalledWith("Stopped idle service: app");
    expect(getLastAccess("app")).not.toBeNull();
  });

  it("gives up (no hook, no timer reset) when docker compose stop fails", async () => {
    runShell.mockRejectedValue(new CommandError("Command failed", "daemon down\n"));
    await stopService({ route: "app", composeDir, stopCommand: "./backup.sh" });
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("Failed to stop service app:", "daemon down\n");
    expect(console.log).not.toHaveBeenCalled();
    expect(getLastAccess("app")).toBeNull();
  });

  it("runs the stop hook after docker compose stop and tolerates its failure", async () => {
    runShell
      .mockResolvedValueOnce(ok)
      .mockRejectedValueOnce(new CommandError("Command failed: ./backup.sh", "disk full\n"));
    await stopService({ route: "app", composeDir, stopCommand: "./backup.sh" });
    expect(runShell).toHaveBeenNthCalledWith(2, "./backup.sh", composeDir);
    expect(console.error).toHaveBeenCalledWith("stopCommand for app failed:", "disk full\n");
    expect(console.log).toHaveBeenCalledWith("Stopped idle service: app");
  });

  it("uses the error message when a failing hook printed nothing", async () => {
    runShell.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("killed"));
    await stopService({ route: "app", composeDir, stopCommand: "./backup.sh" });
    expect(console.error).toHaveBeenCalledWith("stopCommand for app failed:", "killed");
  });

  it("treats the hook as the whole stop for services without a composeDir", async () => {
    await stopService({ route: "app", stopCommand: "pkill -f server" });
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(runShell).toHaveBeenCalledWith("pkill -f server", undefined);
    expect(console.log).toHaveBeenCalledWith("Stopped idle service: app");
  });
});
