/**
 * Runs tsc and fails on type errors in our own code.
 * Ignored: cordo ships TypeScript source that doesn't pass our strict flags (skipLibCheck only covers .d.ts),
 * and its generated src/types/cordo.ts augmentation clashes with cordo's own DynamicTypes export.
 */
const IGNORED = [ /^node_modules\//, /^src\/types\/cordo\.ts\(/ ]

const proc = Bun.spawnSync([ 'bunx', 'tsc', '--noEmit', '-p', '.' ], { stdout: 'pipe', stderr: 'pipe' })
const output = proc.stdout.toString() + proc.stderr.toString()

// an error starts at an unindented "file(line,col): error" line; indented lines continue it
const errors: string[] = []
for (const line of output.split('\n')) {
  if (/^\S.*: error TS\d+/.test(line)) errors.push(line)
  else if (line.startsWith(' ') && errors.length) errors[errors.length - 1] += '\n' + line
}

const ours = errors.filter(e => !IGNORED.some(re => re.test(e)))
for (const e of ours) console.error(e)
console.log(`${ours.length} type error(s), ${errors.length - ours.length} ignored in third-party/generated files`)
process.exit(ours.length ? 1 : 0)
