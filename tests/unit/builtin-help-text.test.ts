import { describe, expect, it } from 'vitest';
import { compileScaffold, type ScaffoldDefinition } from '../../src/core/authoring.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { formatPluginInfo, formatPluginListEntry } from '../../src/cli/pluginHelp.js';
import webAppScaffold from '../../src/plugins/web-app-stackfold/scaffold.js';
import nodeHttpApiJson from '../../src/plugins/node-http-api-stackfold/scaffold.json' with { type: 'json' };
import pluginBuilderScaffold from '../../src/plugins/plugin-builder/scaffold.js';
import pluginScaffoldScaffold from '../../src/plugins/plugin-scaffold/scaffold.js';

const evaluator = new JsonLogicExpressionEvaluator();

describe('built-in stacks: list and info text', () => {
  const webApp = compileScaffold(webAppScaffold as ScaffoldDefinition, evaluator);
  const nodeHttpApi = compileScaffold(nodeHttpApiJson as ScaffoldDefinition, evaluator);
  const pluginBuilder = compileScaffold(pluginBuilderScaffold as ScaffoldDefinition, evaluator);
  const pluginScaffold = compileScaffold(pluginScaffoldScaffold as ScaffoldDefinition, evaluator);

  it('web-app-stackfold', () => {
    expect(formatPluginListEntry(webApp)).toEqual([
      'Web App (web-app-stackfold)',
      '    Web app: a standalone HTML file, or a Vite single-page app in React, Vue or',
      '    vanilla TypeScript (with vitest and ESLint).',
    ]);
    expect(formatPluginInfo(webApp)).toEqual([
      'Web App (web-app-stackfold)',
      'Web app: a standalone HTML file, or a Vite single-page app in React, Vue or vanilla TypeScript (with vitest and ESLint).',
      '',
      'Choose one appType during init: a single, dependency-free standalone HTML file (no server, no network after load), or a Vite-powered single-page app in React, Vue, or plain vanilla TS (client-side routing-ready, no SSR). vitest + eslint are wired in for every SPA choice, regardless of framework.',
      '',
      'Questions:',
      '  appName (input): Application name [default: my-web-app]',
      '  description (input): Short description [default: A web app.]',
      '  author (input): Author (optional, used for package.json and an MIT LICENSE) [default: ]',
      '  appType (select): App type [one of: standalone-html, spa-react, spa-vue, spa-vanilla] [default: spa-react]',
      '  includeStackfoldIntro (confirm): Include a short Stackfold intro on the main screen? (you can remove it anytime) [default: true]',
    ]);
  });

  it('node-http-api-stackfold', () => {
    expect(formatPluginListEntry(nodeHttpApi)).toEqual([
      'Node HTTP API (node-http-api-stackfold)',
      '    Generates a dependency-free Node.js + TypeScript HTTP microservice',
      '    (node:http only) with router, JSON body parsing, structured logs,',
      '    health/readiness probes, graceful shutdown, and optional CORS, Dockerfile',
      '    and example resource.',
    ]);
    expect(formatPluginInfo(nodeHttpApi)).toEqual([
      'Node HTTP API (node-http-api-stackfold)',
      'Generates a dependency-free Node.js + TypeScript HTTP microservice (node:http only) with router, JSON body parsing, structured logs, health/readiness probes, graceful shutdown, and optional CORS, Dockerfile and example resource.',
      '',
      'Zero runtime dependencies: node:http only. Dev tooling: typescript, vitest, tsx, @types/node. Questions: projectName, description, port, cors, docker, exampleResource.',
      '',
      'Questions:',
      '  projectName (input): Project name? [default: my-service]',
      '  description (input): Short description? [default: An HTTP microservice]',
      '  port (input): Default HTTP port? [default: 3000]',
      '  cors (confirm): Include CORS support? [default: false]',
      '  docker (confirm): Include a Dockerfile? [default: false]',
      '  exampleResource (confirm): Include example resource /api/v1/items? [default: false]',
    ]);
  });

  it('plugin-builder', () => {
    expect(formatPluginListEntry(pluginBuilder)).toEqual([
      'Plugin Builder (plugin-builder)',
      '    Scaffolds a new stackfold plugin inside a stackfold repository checkout and',
      '    registers it in the CLI.',
    ]);
    expect(formatPluginInfo(pluginBuilder)).toEqual([
      'Plugin Builder (plugin-builder)',
      'Scaffolds a new stackfold plugin inside a stackfold repository checkout and registers it in the CLI.',
      '',
      'Generates a new plugin as a TypeScript scaffold.ts plus sibling .hbs templates under src/plugins/<pluginId>/, compiles its scaffold.json with `stackfold scaffold synth`, and registers it in src/cli/index.ts. Run `stackfold init plugin-builder src/plugins --force` from the root of a stackfold checkout with its dependencies installed. `--force` is needed because src/plugins already holds the other plugins; existing files there are never overwritten. For a standalone plugin that needs no checkout, use `plugin-scaffold` instead.',
      '',
      'Questions:',
      '  pluginId (input): Plugin id (kebab-case, e.g. "my-cool-plugin") [default: my-plugin]',
      '  displayName (input): Display name (shown in `stackfold list`/`info`) [default: My Plugin]',
      '  description (input): Short description (shown in listings) [default: A stackfold plugin.]',
      '  author (input): Author [default: ]',
    ]);
  });

  it('plugin-scaffold', () => {
    expect(formatPluginListEntry(pluginScaffold)).toEqual([
      'Plugin Scaffold (plugin-scaffold)',
      '    Scaffolds a standalone stackfold plugin that needs no repository checkout: a',
      '    TypeScript scaffold.ts using the "stackfold/authoring" API, compiled with',
      '    `stackfold scaffold synth`. Prints the `stackfold plugin register` command',
      '    to run next.',
    ]);
    expect(formatPluginInfo(pluginScaffold)).toEqual([
      'Plugin Scaffold (plugin-scaffold)',
      'Scaffolds a standalone stackfold plugin that needs no repository checkout: a TypeScript scaffold.ts using the "stackfold/authoring" API, compiled with `stackfold scaffold synth`. Prints the `stackfold plugin register` command to run next.',
      '',
      'Generates a standalone stackfold plugin: a TypeScript scaffold.ts plus sibling .hbs templates and its own package.json ("type": "module"), importing the authoring API from the installed "stackfold" package — no repository checkout needed. Compiles its scaffold.json with `stackfold scaffold synth`, then prints the exact `stackfold plugin register` command to run next. Run `stackfold init plugin-scaffold <directory>`: the plugin is created in that directory, which can have any name.',
      '',
      'Questions:',
      '  pluginId (input): Plugin id (kebab-case, e.g. "my-cool-plugin") [default: my-plugin]',
      '  displayName (input): Display name (shown in `stackfold list`/`info`) [default: My Plugin]',
      '  description (input): Short description (shown in listings) [default: A stackfold plugin.]',
      '  author (input): Author [default: ]',
    ]);
  });
});
