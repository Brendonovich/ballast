import { Schema } from "effect";

/** Whether a project's third-party packages are installed. */
export const ProjectDependencyStatus = Schema.Literals([
  "missing",
  "installing",
  "stale",
  "ready",
]);
export type ProjectDependencyStatus = typeof ProjectDependencyStatus.Type;

export const ProjectDependency = Schema.Struct({
  name: Schema.String,
  /** The range or spec written in package.json. */
  spec: Schema.String,
  /** The installed package version, when present. */
  version: Schema.optionalKey(Schema.String),
  installed: Schema.Boolean,
  /** Provided by the Ballast service, not installed from the registry. */
  serviceOwned: Schema.Boolean,
});
export type ProjectDependency = typeof ProjectDependency.Type;

export const ProjectDependencies = Schema.Struct({
  projectId: Schema.String,
  status: ProjectDependencyStatus,
  dependencies: Schema.Array(ProjectDependency),
  installedAt: Schema.optionalKey(Schema.Number),
  /** The last install failure; cleared by a successful install. */
  error: Schema.optionalKey(Schema.String),
});
export type ProjectDependencies = typeof ProjectDependencies.Type;

export const AddProjectDependencyRequest = Schema.Struct({
  projectId: Schema.String,
  /** Package name or a full npm spec such as `@scope/name@^1`. */
  package: Schema.String,
  /** Ignored when `package` already carries a version or tag. */
  spec: Schema.optionalKey(Schema.String),
});
export type AddProjectDependencyRequest = typeof AddProjectDependencyRequest.Type;

export const RemoveProjectDependencyRequest = Schema.Struct({
  projectId: Schema.String,
  name: Schema.String,
});
export type RemoveProjectDependencyRequest = typeof RemoveProjectDependencyRequest.Type;
