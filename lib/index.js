/**
 * @import {VFileMessage} from 'vfile-message'
 * @import {Options as EngineOptions} from 'unified-engine'
 */

/**
 * @typedef {Pick<
 *   EngineOptions,
 *   | 'ignoreName'
 *   | 'packageField'
 *   | 'pluginPrefix'
 *   | 'plugins'
 *   | 'rcName'
 * >} EngineFields
 */

/**
 * @typedef LanguageServerFields
 * @property {string} processorName
 *   The package ID of the expected processor (example: `'remark'`).
 *   Will be loaded from the local workspace.
 * @property {string} [processorSpecifier='default']
 *   The specifier to get the processor on the resolved module.
 *   For example, remark uses the specifier `remark` to expose its processor and
 *   a default export can be requested by passing `'default'` (the default).
 * @property {EngineOptions['processor']} [defaultProcessor]
 *   Optional fallback processor to use if `processorName` can’t be found
 *   locally in `node_modules`.
 *   This can be used to ship a processor with your package, to be used if no
 *   processor is found locally.
 *   If this isn’t passed, a warning is shown if `processorName` can’t be found.
 * @property {string} configurationSection
 *   This option will be used to give the client a hint of which configuration
 *   section to use.
 *   For example VSCode extensions use this to pick only settings that use this
 *   as a prefix in order to prevent conflicts and reduce the amount of data
 *   sent to the language server.
 */

/**
 * @typedef {EngineFields & LanguageServerFields} Options
 */

/**
 * @typedef UnifiedLanguageServerSettings
 * @property {boolean} [requireConfig=false]
 *   If true, files will only be checked if a configuration file is present.
 * @property {string | undefined} [ignorePath]
 *   Filepath to an ignore file to load.
 *   When relative, it is resolved from the workspace folder.
 * @property {'cwd' | 'dir' | undefined} [ignorePathResolveFrom]
 *   Resolve patterns in `ignorePath` from the workspace folder (`'cwd'`)
 *   or the ignore file’s folder (`'dir'`, the default).
 */

import {existsSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {PassThrough} from 'node:stream'
import {fileURLToPath, pathToFileURL} from 'node:url'

import {findUp} from 'find-up'
import {loadPlugin} from 'load-plugin'
import {engine} from 'unified-engine'
import {fromPoint, fromPosition} from 'unist-util-lsp'
import {VFile} from 'vfile'
import {
  CodeAction,
  CodeActionKind,
  createConnection,
  Diagnostic,
  DiagnosticSeverity,
  DidChangeConfigurationNotification,
  Position,
  ProposedFeatures,
  Range,
  TextDocuments,
  TextDocumentSyncKind,
  TextEdit
} from 'vscode-languageserver/node'
import {TextDocument} from 'vscode-languageserver-textdocument'

/**
 * Convert a vfile message to a language server protocol diagnostic.
 *
 * @param {VFileMessage} message
 *   The vfile message to convert.
 * @param {boolean} useMarkupContent
 *   Whether or not use markup content for the diagnostic message.
 * @returns {Diagnostic}
 *   An LSP diagnostic that represents the message.
 */
function vfileMessageToDiagnostic(message, useMarkupContent) {
  let {cause, expected, fatal, note, place, reason, ruleId, source, url} =
    message

  if (note) {
    if (useMarkupContent) {
      reason += '\n'
    }
    reason += `\n${note}`
  }

  const diagnostic = Diagnostic.create(
    place
      ? 'start' in place
        ? fromPosition(place)
        : {start: fromPoint(place), end: fromPoint(place)}
      : Range.create(0, 0, 0, 0),
    useMarkupContent ? {kind: 'markdown', value: reason} : reason,
    fatal === true
      ? DiagnosticSeverity.Error
      : fatal === false
        ? DiagnosticSeverity.Warning
        : DiagnosticSeverity.Information,
    ruleId || undefined,
    source || undefined
  )
  if (url) {
    diagnostic.codeDescription = {href: url}
  }

  if (expected) {
    // type-coverage:ignore-next-line
    diagnostic.data = {
      expected
    }
  }

  if (typeof cause === 'object' && cause && 'stack' in cause) {
    diagnostic.message += `\n${cause.stack}`
  }

  return diagnostic
}

/**
 * Convert language server protocol text document to a vfile.
 *
 * @param {TextDocument} document
 *   The LSP document to convert.
 * @param {string} cwd
 *   The CWD of the context in which the document is processed.
 * @returns {VFile}
 *   The vfile that represents the LSP document.
 */
function lspDocumentToVfile(document, cwd) {
  return new VFile({
    cwd,
    path: new URL(document.uri),
    value: document.getText(),
    data: {lspDocumentUri: document.uri}
  })
}

/**
 * Create a language server for a unified ecosystem.
 *
 * @param {Options} options
 *   Configuration for `unified-engine` and the language server.
 */
export function createUnifiedLanguageServer({
  configurationSection,
  defaultProcessor,
  ignoreName,
  packageField,
  pluginPrefix,
  plugins,
  processorName,
  processorSpecifier = 'default',
  rcName
}) {
  const connection = createConnection(ProposedFeatures.all)
  const documents = new TextDocuments(TextDocument)

  /** @type {Set<string>} */
  const workspaces = new Set()

  /** @type {UnifiedLanguageServerSettings} */
  const globalSettings = {requireConfig: false}

  /** @type {Map<string, Promise<Required<Pick<UnifiedLanguageServerSettings, 'requireConfig'>> & Pick<UnifiedLanguageServerSettings, 'ignorePath' | 'ignorePathResolveFrom'>>>} */
  const documentSettings = new Map()
  let hasWorkspaceFolderCapability = false
  let hasDiagnosticMarkupMessageSupport = false
  let hasConfigurationCapability = false

  /**
   * @param {string} scopeUri
   *   The URI for which to get document settings.
   * @returns {UnifiedLanguageServerSettings | Promise<UnifiedLanguageServerSettings>}
   *   The language server settings that apply to the given URI.
   */
  function getDocumentSettings(scopeUri) {
    if (!hasConfigurationCapability) {
      return globalSettings
    }

    let result = documentSettings.get(scopeUri)
    if (!result) {
      result = connection.workspace
        .getConfiguration({scopeUri, section: configurationSection})
        .then((/** @type {Record<string, unknown>} */ raw) => ({
          requireConfig: Boolean(raw.requireConfig),
          ignorePath:
            typeof raw.ignorePath === 'string' ? raw.ignorePath : undefined,
          ignorePathResolveFrom:
            raw.ignorePathResolveFrom === 'cwd' ||
            raw.ignorePathResolveFrom === 'dir'
              ? raw.ignorePathResolveFrom
              : undefined
        }))
      documentSettings.set(scopeUri, result)
    }

    return result
  }

  /**
   * @typedef ProcessOptions
   * @property {string} cwd
   * @property {VFile[]} files
   * @property {boolean} alwaysStringify
   * @property {boolean} ignoreUnconfigured
   * @property {string | undefined} ignorePath
   * @property {'cwd' | 'dir' | undefined} ignorePathResolveFrom
   */

  /**
   * @param {ProcessOptions} options
   *   Options to use for processing the workspace.
   * @returns {Promise<VFile[]>}
   *   The files that were processed in the workspace.
   */
  async function processWorkspace({
    alwaysStringify,
    cwd,
    files,
    ignorePath,
    ignorePathResolveFrom,
    ignoreUnconfigured
  }) {
    /** @type {EngineOptions['processor']} */
    let processor

    try {
      processor = /** @type {EngineOptions['processor']} */ (
        await loadPlugin(processorName, {
          from: pathToFileURL(`${cwd}/`),
          key: processorSpecifier
        })
      )
    } catch (error) {
      const exception = /** @type {NodeJS.ErrnoException} */ (error)

      // Pass other funky errors through.
      /* c8 ignore next 3 */
      if (!(exception instanceof AggregateError)) {
        throw error
      }

      if (!defaultProcessor) {
        connection.window.showInformationMessage(
          `Cannot turn on language server without \`${
            processorName
          }\` locally. Run \`npm install ${processorName}\` to enable it`
        )
        return []
      }

      connection.console.log(
        `Cannot find \`${
          processorName
        }\` locally but using \`defaultProcessor\`, original error:\n${
          exception.stack
        }`
      )

      processor = defaultProcessor
    }

    // Resolve a relative ignore path against the workspace folder.
    const resolvedIgnorePath = ignorePath ? resolve(cwd, ignorePath) : undefined

    return new Promise((r) => {
      engine(
        {
          alwaysStringify,
          cwd,
          files,
          ignoreName,
          ignorePath: resolvedIgnorePath,
          ignorePathResolveFrom,
          ignoreUnconfigured,
          packageField,
          pluginPrefix,
          plugins,
          processor,
          quiet: false,
          rcName,
          silentlyIgnore: true,
          streamError: new PassThrough(),
          streamOut: new PassThrough()
        },
        (error) => {
          // An error never occured and can’t be reproduced. This is an internal
          // error in unified-engine. If a plugin throws, it’s reported as a
          // vfile message.
          if (error) {
            for (const file of files) {
              file.message(error).fatal = true
            }
          }

          r(files)
        }
      )
    })
  }

  /**
   * Process various LSP text documents using unified and send back the
   * resulting messages as diagnostics.
   *
   * @param {TextDocument[]} textDocuments
   *   The text documents to process.
   * @param {boolean} alwaysStringify
   *   Passed to {@link engine}
   * @returns {Promise<VFile[]>}
   *   The processed vfile instances.
   */
  async function processDocuments(textDocuments, alwaysStringify = false) {
    // LSP uses `file:` URLs (hrefs), `unified-engine` expects a paths.
    // `process.cwd()` does not add a final slash, but `file:` URLs often do.
    const workspacesAsPaths = [...workspaces]
      .map((d) => d.replace(/[/\\]?$/, ''))
      // Sort the longest (closest to the file) first.
      .sort((a, b) => b.length - a.length)

    /**
     * @typedef Group
     * @property {string} cwd
     * @property {boolean} ignoreUnconfigured
     * @property {string | undefined} ignorePath
     * @property {'cwd' | 'dir' | undefined} ignorePathResolveFrom
     * @property {VFile[]} files
     */
    /** @type {Map<string, Group>} */
    const groups = new Map()

    await Promise.all(
      textDocuments.map(async (textDocument) => {
        /** @type {string | undefined} */
        let cwd
        if (workspaces.size === 0) {
          cwd = await findUp(
            (directory) => {
              const packageExists = existsSync(join(directory, 'package.json'))
              if (packageExists) {
                return directory
              }

              const gitExists = existsSync(join(directory, '.git'))
              if (gitExists) {
                return directory
              }
            },
            {
              cwd: dirname(fileURLToPath(textDocument.uri)),
              type: 'directory'
            }
          )
        } else {
          // Because the workspaces are sorted longest to shortest, the first
          // match is closest to the file.
          const ancestor = workspacesAsPaths.find((d) =>
            textDocument.uri.startsWith(`${d}/`)
          )
          if (ancestor) {
            cwd = fileURLToPath(ancestor)
          }
        }

        if (!cwd) {
          return
        }

        const configuration = await getDocumentSettings(textDocument.uri)

        const file = lspDocumentToVfile(textDocument, cwd)

        const ignoreUnconfigured = Boolean(configuration.requireConfig)
        const {ignorePath, ignorePathResolveFrom} = configuration
        const key = `${cwd}\0${ignoreUnconfigured ? '1' : '0'}\0${
          ignorePath || ''
        }\0${ignorePathResolveFrom || ''}`
        let group = groups.get(key)
        if (!group) {
          group = {
            cwd,
            ignoreUnconfigured,
            ignorePath,
            ignorePathResolveFrom,
            files: []
          }
          groups.set(key, group)
        }

        group.files.push(file)
      })
    )

    /** @type {Array<Promise<Array<VFile>>>} */
    const promises = []

    for (const group of groups.values()) {
      promises.push(
        processWorkspace({
          cwd: group.cwd,
          files: group.files,
          alwaysStringify,
          ignoreUnconfigured: group.ignoreUnconfigured,
          ignorePath: group.ignorePath,
          ignorePathResolveFrom: group.ignorePathResolveFrom
        })
      )
    }

    const listsOfFiles = await Promise.all(promises)
    return listsOfFiles.flat()
  }

  /**
   * Process various LSP text documents using unified and send back the
   * resulting messages as diagnostics.
   *
   * @param {TextDocument[]} textDocuments
   *   The text documents to process.
   */
  async function checkDocuments(...textDocuments) {
    const documentVersions = new Map(
      textDocuments.map((document) => [document.uri, document.version])
    )
    const files = await processDocuments(textDocuments)

    for (const file of files) {
      // All the vfiles we create have a `lspDocumentUri`.
      const uri = /** @type {string} */ (file.data.lspDocumentUri)

      connection.sendDiagnostics({
        uri,
        version: documentVersions.get(uri),
        // eslint-disable-next-line no-loop-func
        diagnostics: file.messages.map((message) =>
          vfileMessageToDiagnostic(message, hasDiagnosticMarkupMessageSupport)
        )
      })
    }
  }

  connection.onInitialize((event) => {
    if (event.workspaceFolders) {
      for (const workspace of event.workspaceFolders) {
        workspaces.add(workspace.uri)
      }
    }

    if (workspaces.size === 0 && event.rootUri) {
      workspaces.add(event.rootUri)
    }

    hasConfigurationCapability = Boolean(
      event.capabilities.workspace?.configuration
    )
    hasDiagnosticMarkupMessageSupport = Boolean(
      event.capabilities.textDocument?.diagnostic?.markupMessageSupport
    )
    hasWorkspaceFolderCapability = Boolean(
      event.capabilities.workspace?.workspaceFolders
    )

    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Full,
        documentFormattingProvider: true,
        codeActionProvider: {
          codeActionKinds: [CodeActionKind.QuickFix],
          resolveProvider: true
        },
        workspace: hasWorkspaceFolderCapability
          ? {workspaceFolders: {supported: true, changeNotifications: true}}
          : undefined
      }
    }
  })

  connection.onInitialized(() => {
    if (hasConfigurationCapability) {
      connection.client.register(DidChangeConfigurationNotification.type)
    }

    if (hasWorkspaceFolderCapability) {
      connection.workspace.onDidChangeWorkspaceFolders((event) => {
        for (const workspace of event.removed) {
          workspaces.delete(workspace.uri)
        }

        for (const workspace of event.added) {
          workspaces.add(workspace.uri)
        }

        checkDocuments(...documents.all())
      })
    }
  })

  connection.onDocumentFormatting(async (event) => {
    const document = documents.get(event.textDocument.uri)

    // This might happen if a client calls this function without synchronizing
    // the document first.
    if (!document) {
      return
    }

    const [file] = await processDocuments([document], true)

    if (!file) {
      return
    }

    const result = String(file)
    const text = document.getText()
    if (result === text) {
      return
    }

    const start = Position.create(0, 0)
    const end = document.positionAt(text.length)

    return [TextEdit.replace(Range.create(start, end), result)]
  })

  documents.onDidChangeContent((event) => {
    checkDocuments(event.document)
  })

  // Send empty diagnostics for closed files.
  documents.onDidClose((event) => {
    const {uri, version} = event.document
    connection.sendDiagnostics({
      uri,
      version,
      diagnostics: []
    })
    documentSettings.delete(uri)
  })

  // Check everything again if the file system watched by the client changes.
  connection.onDidChangeWatchedFiles(() => {
    checkDocuments(...documents.all())
  })

  connection.onDidChangeConfiguration((change) => {
    if (hasConfigurationCapability) {
      // Reset all cached document settings
      documentSettings.clear()
    } else {
      const {settings} =
        /** @type {Omit<typeof change, 'settings'> & { settings: Record<string, unknown> }} */ (
          change
        )
      globalSettings.requireConfig = Boolean(settings.requireConfig)
      globalSettings.ignorePath =
        typeof settings.ignorePath === 'string'
          ? settings.ignorePath
          : undefined
      globalSettings.ignorePathResolveFrom =
        settings.ignorePathResolveFrom === 'cwd' ||
        settings.ignorePathResolveFrom === 'dir'
          ? settings.ignorePathResolveFrom
          : undefined
    }

    // Revalidate all open text documents
    checkDocuments(...documents.all())
  })

  connection.onCodeAction((event) => {
    /** @type {CodeAction[]} */
    const codeActions = []

    const document = documents.get(event.textDocument.uri)

    // This might happen if a client calls this function without synchronizing
    // the document first.
    if (!document) {
      return
    }

    for (const diagnostic of event.context.diagnostics) {
      // eslint-disable-next-line prefer-destructuring
      const data = /** @type {{expected?: unknown[]}} */ (
        // type-coverage:ignore-next-line
        diagnostic.data
      )
      if (typeof data !== 'object' || !data) {
        continue
      }

      const {expected} = data

      if (!Array.isArray(expected)) {
        continue
      }

      const {end, start} = diagnostic.range
      const actual = document.getText(diagnostic.range)

      for (const replacement of expected) {
        if (typeof replacement !== 'string') {
          continue
        }

        const codeAction = CodeAction.create(
          replacement
            ? start.line === end.line && start.character === end.character
              ? `Insert \`${replacement}\``
              : `Replace \`${actual}\` with \`${replacement}\``
            : `Remove \`${actual}\``,
          {
            changes: {
              [document.uri]: [TextEdit.replace(diagnostic.range, replacement)]
            }
          },
          CodeActionKind.QuickFix
        )

        if (expected.length === 1) {
          codeAction.isPreferred = true
        }

        codeActions.push(codeAction)
      }
    }

    return codeActions
  })

  documents.listen(connection)
  connection.listen()
}
