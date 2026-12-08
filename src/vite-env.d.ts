declare module '*.tmj' {
  // An ambient wildcard module needs an inline import to resolve a project-relative type.
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const level: import('./games/platformer/levelSchema').PlatformerLevel;
  export default level;
}
