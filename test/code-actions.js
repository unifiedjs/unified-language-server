/**
 * @import {Plugin} from 'unified'
 */

import {createUnifiedLanguageServer} from 'unified-language-server'

createUnifiedLanguageServer({
  configurationSection: 'remark',
  processorName: 'remark',
  processorSpecifier: 'remark',
  plugins: [warn]
})

/** @type {Plugin<[]>} */
function warn() {
  return (_, file) => {
    // Insert
    let message = file.message('', {line: 1, column: 1})
    message.expected = ['insert me']

    // Replace
    message = file.message('', {
      start: {line: 1, column: 1},
      end: {line: 1, column: 7}
    })
    message.expected = ['replacement']

    // Delete
    message = file.message('', {
      start: {line: 1, column: 1},
      end: {line: 1, column: 7}
    })
    message.expected = ['']

    // Insert
    message = file.message('', {
      start: {line: 1, column: 1},
      end: {line: 1, column: 7}
    })
    message.expected = ['alternative a', 'alternative b']

    message = file.message('', {line: 1, column: 1})
    // @ts-expect-error We are deliberately testing invalid types here, because
    // The expected field used to be untyped for a long time.
    message.expected = 'insert me'
    message = file.message('', {line: 1, column: 1})
    // @ts-expect-error
    message.expected = [12]
    file.message('', {line: 1, column: 1})
  }
}
