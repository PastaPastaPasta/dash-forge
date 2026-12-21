/**
 * Files a diff shows collapsed by default, as GitHub does: dependency lock files, minified code,
 * source maps and protobuf output, by name alone (the common cases of linguist's generated.rb).
 * A `.gitattributes` `linguist-generated` mark is not read.
 */

const LOCK_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'deno.lock',
  'Cargo.lock',
  'Gemfile.lock',
  'composer.lock',
  'poetry.lock',
  'Pipfile.lock',
  'pdm.lock',
  'uv.lock',
  'go.sum',
  'flake.lock',
  'Podfile.lock',
  'Package.resolved',
  'Cartfile.resolved',
  'mix.lock',
  'pubspec.lock',
  'gradle.lockfile',
  'packages.lock.json',
  'paket.lock',
  'shard.lock',
])

const GENERATED_NAME = /[.-]min\.(js|mjs|cjs|css)$|\.map$|\.pb\.(go|cc|h|swift)$|\.pb\.gw\.go$|_pb2(_grpc)?\.pyi?$|\.designer\.cs$/i

/** Whether a changed file is a lock file or generated output, whose diff starts collapsed. */
export function isGeneratedPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return LOCK_FILES.has(name) || GENERATED_NAME.test(name)
}
