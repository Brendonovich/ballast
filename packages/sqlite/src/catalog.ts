import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";
import { sqliteDatabaseResource } from "./resource.ts";

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/sqlite",
  description: "Local SQLite databases queried through effect/sql.",
  resources: [sqliteDatabaseResource],
  exports: ["Database"],
};

export const sqlitePackage: PackageInfo = describePackage(ballastPackage);
