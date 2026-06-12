import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

type FileSelectorOptions = {
  title: string;
  initialDirectory?: string;
};

const POWERSHELL_CANDIDATES = ["powershell.exe", "pwsh.exe"] as const;

function getDesktopDirectory(): string {
  return join(homedir(), "Desktop");
}

function escapeForSingleQuotedPowerShell(value: string): string {
  return value.replace(/'/g, "''");
}

function createDialogScript(options: FileSelectorOptions): string {
  const initialDirectory = escapeForSingleQuotedPowerShell(options.initialDirectory ?? getDesktopDirectory());
  const title = escapeForSingleQuotedPowerShell(options.title);

  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
    `$dialog.InitialDirectory = '${initialDirectory}'`,
    `$dialog.Title = '${title}'`,
    "$dialog.Filter = 'JSON files (*.json)|*.json|All files (*.*)|*.*'",
    "$dialog.CheckFileExists = $true",
    "$dialog.Multiselect = $false",
    "$dialog.RestoreDirectory = $false",
    "$result = $dialog.ShowDialog()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK) {",
    "  [Console]::Out.Write($dialog.FileName)",
    "}",
  ].join("; ");
}

function runPowerShellDialog(script: string): string | undefined {
  for (const command of POWERSHELL_CANDIDATES) {
    const result = spawnSync(command, ["-NoProfile", "-STA", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
    });

    if (result.error) {
      continue;
    }

    if (result.status !== 0) {
      const stderr = result.stderr.trim();
      throw new Error(stderr || `File picker command failed with exit code ${result.status}.`);
    }

    const selectedPath = result.stdout.trim();
    return selectedPath || undefined;
  }

  throw new Error("Unable to launch a Windows file picker because neither powershell.exe nor pwsh.exe is available.");
}

export function selectJsonFile(options: FileSelectorOptions): string | undefined {
  if (process.platform !== "win32") {
    throw new Error("Interactive JSON file selection is only supported on Windows.");
  }

  return runPowerShellDialog(createDialogScript(options));
}

export function getDefaultSelectionDirectory(selectedPath: string | undefined): string {
  return selectedPath ? dirname(selectedPath) : getDesktopDirectory();
}