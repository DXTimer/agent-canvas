import {
  environmentCommandBase,
  ProjectEnvironmentResolver,
} from "../packages/daemon/src/secrets/project-environments";

/** Prepare once, then share the same selected values with daemon and control. */
export async function developmentEnvironment(
  root = process.cwd(),
  ambient: NodeJS.ProcessEnv = process.env,
  resolver = new ProjectEnvironmentResolver(),
) {
  const { app } = await resolver.resolve(root, "development", "app");
  return {
    ...environmentCommandBase(app.purpose, app.target.inherit ?? [], ambient),
    ...app.resolved.values,
  };
}
