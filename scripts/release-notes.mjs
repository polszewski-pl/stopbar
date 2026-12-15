// Run from the checkout root in both release jobs. Nothing goes to stdout until validation succeeds.
import {readFileSync} from 'node:fs'

function releaseNotes(tag, markdown) {
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag)) throw Error('expected a version tag')
  const version = tag.slice(1)
  const sections = markdown.replace(/\r\n?/g, '\n').split(/^##[ \t]+/m).slice(1)
  const matches = sections.filter(section => {
    const first = section.split(/\s/, 1)[0]
    return first === version || first === '[' + version + ']'
  })
  if (matches.length !== 1) throw Error('expected one section for ' + version)
  const [header, ...body] = matches[0].split('\n')
  const date = /[ \t]+\((\d{4}-\d{2}-\d{2})\)[ \t]*$/.exec(header)?.[1]
  const time = Date.parse(date + 'T00:00:00Z')
  if (!date || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date ||
      ![version, '[' + version + ']'].includes(header.slice(0,header.indexOf('(')).trim())) {
    throw Error('expected a release date (YYYY-MM-DD) for ' + version)
  }
  if (!body.some(line => line.trim() && !line.trimStart().startsWith('#'))) throw Error('empty section for ' + version)
  return body.join('\n').trim()
}

try {
  console.log(releaseNotes(process.argv[2] ?? '', readFileSync('CHANGELOG.md', 'utf8')))
} catch (error) {
  console.error('CHANGELOG.md: ' + error.message)
  process.exitCode = 1
}
