/**
 * @import {Root} from 'mdast'
 * @import {Plugin} from 'unified'
 */

/** @type {Plugin<[], Root>} */
export default function oneError() {
  throw new Error('Whoops!')
}
