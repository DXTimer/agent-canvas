// A basename adapter keeps the upstream BrowserRouter and route definitions intact.
export * from "../../third_party/skills-manager/node_modules/react-router-dom";
import {
  BrowserRouter as UpstreamRouter,
  type BrowserRouterProps,
} from "../../third_party/skills-manager/node_modules/react-router-dom";
export function BrowserRouter(props: BrowserRouterProps) {
  return <UpstreamRouter {...props} basename="/skills-manager" />;
}
