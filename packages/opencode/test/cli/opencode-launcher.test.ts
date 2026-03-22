import { describe, expect, test } from "bun:test"
import { spawnSync } from "child_process"
import fs from "fs/promises"
import path from "path"
import { fileURLToPath } from "url"
import { tmpdir } from "../fixture/fixture"

type Scenario = {
  env?: Record<string, string>
  argv?: string[]
  platform?: string
  arch?: string
  spawnStatus?: number
  install?: (installDir: string) => Promise<void>
}

type ScenarioResult = {
  installDir: string
  calls: Array<{
    target: string
    args: string[]
    stdio: string | undefined
  }>
  errors: string[]
  exitCode: number | null
}

const launcherPath = fileURLToPath(new URL("../../bin/opencode", import.meta.url))

async function writeFile(filePath: string, contents = "") {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, contents)
}

async function createPlatformBinary(installDir: string, packageName: string, binaryName: string) {
  await writeFile(path.join(installDir, "node_modules", packageName, "bin", binaryName), "stub")
}

async function runLauncherScenario(options: Scenario): Promise<ScenarioResult> {
  await using tmp = await tmpdir()
  const installDir = path.join(tmp.path, "install")
  const fakeLauncherPath = path.join(installDir, "bin", "opencode")
  const scenarioPath = path.join(tmp.path, "scenario.json")
  const harnessPath = path.join(tmp.path, "launcher-harness.cjs")

  await writeFile(fakeLauncherPath, "#!/usr/bin/env node\n")
  await options.install?.(installDir)

  await fs.writeFile(
    scenarioPath,
    JSON.stringify({
      launcherPath,
      fakeLauncherPath,
      env: options.env ?? {},
      argv: options.argv ?? ["--version"],
      platform: options.platform ?? "win32",
      arch: options.arch ?? "arm64",
      spawnStatus: options.spawnStatus ?? 0,
    }),
  )

  await fs.writeFile(
    harnessPath,
    String.raw`const fs = require("fs")
const path = require("path")
const Module = require("module")
const scenario = JSON.parse(fs.readFileSync(process.env.SCENARIO_PATH, "utf8"))

for (const key of ["OPENCRAB_BIN_PATH", "OPENCODE_BIN_PATH"]) {
  delete process.env[key]
}
for (const [key, value] of Object.entries(scenario.env || {})) {
  process.env[key] = value
}

process.argv = [process.execPath, scenario.fakeLauncherPath, ...(scenario.argv || [])]

const calls = []
const errors = []
const realChildProcess = require("child_process")
const realFs = require("fs")
const realOs = require("os")
const EXIT = Symbol("EXIT")

const childProcess = {
  ...realChildProcess,
  spawnSync(target, args, options) {
    calls.push({
      target,
      args: Array.isArray(args) ? args : [],
      stdio: options && options.stdio,
    })
    return { status: scenario.spawnStatus }
  },
}

const fsMock = {
  ...realFs,
  realpathSync(filePath, ...rest) {
    if (filePath === scenario.launcherPath || filePath === scenario.fakeLauncherPath) {
      return scenario.fakeLauncherPath
    }
    return realFs.realpathSync(filePath, ...rest)
  },
}

const osMock = {
  ...realOs,
  platform() {
    return scenario.platform
  },
  arch() {
    return scenario.arch
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "child_process") return childProcess
  if (request === "fs") return fsMock
  if (request === "os") return osMock
  return originalLoad.call(this, request, parent, isMain)
}

const originalExit = process.exit
const originalError = console.error
let exitCode = null
process.exit = (code) => {
  exitCode = typeof code === "number" ? code : 0
  throw EXIT
}
console.error = (...args) => {
  errors.push(args.join(" "))
}

try {
  const source = fs.readFileSync(scenario.launcherPath, "utf8")
  const entry = new Module(scenario.fakeLauncherPath)
  entry.filename = scenario.fakeLauncherPath
  entry.paths = Module._nodeModulePaths(path.dirname(scenario.fakeLauncherPath))
  entry._compile(source, scenario.fakeLauncherPath)
} catch (error) {
  if (error !== EXIT) throw error
} finally {
  Module._load = originalLoad
  process.exit = originalExit
  console.error = originalError
}

process.stdout.write(JSON.stringify({ installDir: path.dirname(path.dirname(scenario.fakeLauncherPath)), calls, errors, exitCode }))
`,
  )

  const result = spawnSync("node", [harnessPath], {
    cwd: tmp.path,
    env: {
      ...process.env,
      SCENARIO_PATH: scenarioPath,
    },
    encoding: "utf8",
  })

  if (result.status !== 0) {
    throw new Error(`Harness failed with status ${result.status}: ${result.stderr || result.stdout}`)
  }

  return JSON.parse(result.stdout) as ScenarioResult
}

describe("bin/opencode launcher compatibility", () => {
  test("honors OPENCRAB_BIN_PATH", async () => {
    const target = path.join("C:\\", "compat", "opencrab.exe")
    const result = await runLauncherScenario({
      env: {
        OPENCRAB_BIN_PATH: target,
        OPENCODE_BIN_PATH: path.join("C:\\", "compat", "opencode.exe"),
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls).toEqual([
      {
        target,
        args: ["--version"],
        stdio: "inherit",
      },
    ])
  })

  test("honors OPENCODE_BIN_PATH", async () => {
    const target = path.join("C:\\", "compat", "opencode.exe")
    const result = await runLauncherScenario({
      env: {
        OPENCODE_BIN_PATH: target,
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls[0]?.target).toBe(target)
  })

  test("honors .opencrab cache", async () => {
    const result = await runLauncherScenario({
      install: async (installDir) => {
        await writeFile(path.join(installDir, "bin", ".opencrab"), "cached")
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls[0]?.target).toBe(path.join(result.installDir, "bin", ".opencrab"))
  })

  test("honors .opencode cache", async () => {
    const result = await runLauncherScenario({
      install: async (installDir) => {
        await writeFile(path.join(installDir, "bin", ".opencode"), "cached")
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls[0]?.target.endsWith(path.join("bin", ".opencode"))).toBe(true)
  })

  test("uses the new platform package when only it exists", async () => {
    const result = await runLauncherScenario({
      install: async (installDir) => {
        await createPlatformBinary(installDir, "opencrab-windows-arm64", "opencrab.exe")
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls[0]?.target.endsWith(path.join("node_modules", "opencrab-windows-arm64", "bin", "opencrab.exe"))).toBe(true)
  })

  test("uses the old platform package when only it exists", async () => {
    const result = await runLauncherScenario({
      install: async (installDir) => {
        await createPlatformBinary(installDir, "opencode-windows-arm64", "opencode.exe")
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls[0]?.target.endsWith(path.join("node_modules", "opencode-windows-arm64", "bin", "opencode.exe"))).toBe(true)
  })

  test("prefers the new platform package when both exist", async () => {
    const result = await runLauncherScenario({
      install: async (installDir) => {
        await createPlatformBinary(installDir, "opencrab-windows-arm64", "opencrab.exe")
        await createPlatformBinary(installDir, "opencode-windows-arm64", "opencode.exe")
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.calls[0]?.target.endsWith(path.join("node_modules", "opencrab-windows-arm64", "bin", "opencrab.exe"))).toBe(true)
  })
})
