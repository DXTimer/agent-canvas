type NativePackage = { packageName: string; executableName: string };
export const CLAUDE_SDK_EXECUTABLE_ENV: string;
export function claudeSdkNativePackage(
  platform?: string,
  arch?: string,
  libc?: string,
): NativePackage;
export function claudeSdkPackageForTarget(target?: string): NativePackage;
export function writeCompiledDaemonEntry(options: {
  root: string;
  directory: string;
  target?: string;
}): string;
