import { developmentPorts } from "./development-ports";

/** Only connection settings cross from the app environment to the desktop build. */
export function desktopDevelopmentEnvironment(
  environment: NodeJS.ProcessEnv,
  ambient: NodeJS.ProcessEnv = process.env,
) {
  const { daemon, control } = developmentPorts(environment);
  if (daemon === 1420 || control === 1420)
    throw new Error("Port 1420 is reserved for the desktop startup page.");
  return {
    ...ambient,
    AGENT_CANVAS_DAEMON_PORT: String(daemon),
    AGENT_CANVAS_DESKTOP_DEV_ORIGIN: `http://localhost:${control}`,
  };
}
