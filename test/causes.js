/**
 * Messages with causes that are not normal errors:
 * a plain object, an error without a stack, a cyclic cause, and `null`.
 *
 * @type {import('unified').Plugin<[], import('mdast').Root>}
 */
export default function causes() {
  const stackless = error('stackless error')
  stackless.stack = undefined
  const cyclic = error('cyclic error')
  cyclic.cause = cyclic

  const messages = [
    error('Wrapped a plain object', {cause: {message: 'plain object'}}),
    error('Wrapped a stackless error', {cause: stackless}),
    error('Wrapped a cyclic error', {cause: cyclic}),
    error('Wrapped a null cause', {cause: null})
  ]

  return (_, file) => {
    for (const message of messages) {
      file.message(message)
    }
  }
}

/**
 * Make an error, in a named function so that stacks are predictable.
 *
 * @param {string} message
 * @param {{cause?: unknown}} [options]
 * @returns {Error}
 */
function error(message, options) {
  return new Error(message, options)
}
