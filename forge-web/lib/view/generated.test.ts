import { describe, expect, it } from 'vitest'

import { isGeneratedPath } from './generated'

describe('isGeneratedPath', () => {
  it('matches lock files by name, in any directory', () => {
    for (const p of ['package-lock.json', 'forge-web/pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum', 'ios/Podfile.lock', 'uv.lock', 'flake.lock']) {
      expect(isGeneratedPath(p), p).toBe(true)
    }
  })
  it('matches minified code, source maps and protobuf output', () => {
    for (const p of ['dist/app.min.js', 'vendor/jquery-3.7.1.min.js', 'site.min.css', 'app.js.map', 'api/v1/svc.pb.go', 'proto/svc_pb2.py', 'Form1.Designer.cs']) {
      expect(isGeneratedPath(p), p).toBe(true)
    }
  })
  it('leaves source files and look-alikes alone', () => {
    for (const p of ['static/index.html', 'package.json', 'Cargo.toml', 'src/lock.ts', 'yarn.lock.md', 'admin.js', 'mapping.ts', 'pnpm-lock.yaml/README']) {
      expect(isGeneratedPath(p), p).toBe(false)
    }
  })
})
