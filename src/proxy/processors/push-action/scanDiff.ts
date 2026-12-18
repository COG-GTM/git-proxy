/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import escapeStringRegexp from 'escape-string-regexp';
import { Request } from 'express';
import parseDiff, { File } from 'parse-diff';

import { Action, Step } from '../../actions';
import { getCommitConfig, getPrivateOrganizations } from '../../../config';
import { getErrorMessage } from '../../../utils/errors';
import { runGit } from './pushedCommits';

const BLOCK_TYPE = {
  LITERAL: 'Offending Literal',
  PATTERN: 'Offending Pattern',
  PROVIDER: 'PROVIDER',
};

type CombinedMatch = {
  type: string;
  match: RegExp;
};

type RawMatch = {
  type: string;
  literal: string;
  file?: string;
  lines: number[];
  content: string;
};

type Match = {
  type: string;
  literal: string;
  file?: string;
  lines: string;
  content: string;
};

const getDiffViolations = (
  diff: string,
  organization: string,
  step: Step,
): Match[] | string | null => {
  // Commit diff is empty, i.e. '', null or undefined
  if (!diff) {
    step.log('No commit diff found, but this may be legitimate (empty diff).');
    // Empty diff is not necessarily a violation - could be legitimate
    // (e.g., cherry-pick with no changes, reverts, etc.)
    return null;
  }

  // Validation for configured block pattern(s) check
  if (typeof diff !== 'string') {
    step.log('A non-string value has been captured for the commit diff.');
    return 'A non-string value has been captured for the commit diff.';
  }

  const parsedDiff = parseDiff(diff);
  const combinedMatches = combineMatches(organization);

  const res = collectMatches(parsedDiff, combinedMatches);
  // Diff matches configured block pattern(s)
  if (res.length > 0) {
    step.log('Diff is blocked via configured literals/patterns/providers.');
    // combining matches with file and line number
    return res;
  }

  return null;
};

const combineMatches = (organization: string) => {
  const commitConfig = getCommitConfig();
  const privateOrganizations = getPrivateOrganizations();

  // Configured blocked literals
  const blockedLiterals: string[] = commitConfig?.diff?.block?.literals ?? [];

  // Configured blocked patterns
  const blockedPatterns: string[] = commitConfig?.diff?.block?.patterns ?? [];

  // Configured blocked providers
  const blockedProviders: [string, string][] =
    organization && privateOrganizations.includes(organization)
      ? []
      : Object.entries(commitConfig?.diff?.block?.providers ?? []);

  // Combine all matches (literals, patterns)

  const combinedMatches = [
    ...blockedLiterals.map((literal) => ({
      type: BLOCK_TYPE.LITERAL,
      match: new RegExp(escapeStringRegexp(literal), 'gi'), //TODO: swap out escapeStringRegexp() for RegExp.escape() when we require node 24
    })),
    ...blockedPatterns.map((pattern) => ({
      type: BLOCK_TYPE.PATTERN,
      match: new RegExp(pattern, 'gi'),
    })),
    ...blockedProviders.map(([key, value]) => ({
      type: key,
      match: new RegExp(value, 'gi'),
    })),
  ];
  return combinedMatches;
};

const collectMatches = (parsedDiff: File[], combinedMatches: CombinedMatch[]): Match[] => {
  const allMatches: Record<string, RawMatch> = {};
  parsedDiff.forEach((file) => {
    const fileName = file.to || file.from;

    file.chunks.forEach((chunk) => {
      chunk.changes.forEach((change) => {
        if (change.type === 'add') {
          // store line number
          const lineNumber = change.ln;
          // Iterate through each match types - literal, patterns, providers
          combinedMatches.forEach(({ type, match }) => {
            // using Match all to find all occurrences of the pattern in the line
            const matches = [...change.content.matchAll(match)];

            matches.forEach((matchInstance) => {
              const matchLiteral = matchInstance[0];
              const matchKey = `${type}_${matchLiteral}_${fileName}`; // unique key

              if (!allMatches[matchKey]) {
                // match entry
                allMatches[matchKey] = {
                  type,
                  literal: matchLiteral,
                  file: fileName,
                  lines: [],
                  content: change.content.trim(),
                };
              }

              // append line numbers to the list of lines
              allMatches[matchKey].lines.push(lineNumber);
            });
          });
        }
      });
    });
  });

  // convert matches into a final result array, joining line numbers
  const result = Object.values(allMatches).map((match) => ({
    ...match,
    lines: match.lines.join(','), // join the line numbers into a comma-separated string
  }));

  return result;
};

/**
 * The patch each pushed commit introduces. A merge commit (including an
 * octopus merge) is shown as its diff against its first parent, so content
 * added by a conflict resolution is scanned along with the merged changes.
 * @param {Action} action The push, with pushedCommits derived from the repository
 * @return {Promise<string>} Concatenated patches, or '' when there are no commits
 */
const getCommitPatches = async (action: Action): Promise<string> => {
  if (!action.pushedCommits) {
    throw new Error('the pushed commits have not been read from the repository');
  }
  if (action.pushedCommits.length === 0) {
    return '';
  }
  return runGit(
    `${action.proxyGitPath}/${action.repoName}`,
    [
      // pin the merge diff format so host config (log.diffMerges) cannot hide merges;
      // git before 2.31 ignores the unknown key
      '-c',
      'log.diffMerges=first-parent',
      'log',
      '--no-walk=unsorted',
      '--stdin',
      '--format=',
      '--patch',
      // `-m --first-parent` rather than --diff-merges, which needs git 2.31
      '-m',
      '--first-parent',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
    ],
    action.pushedCommits.join('\n') + '\n',
  );
};

const formatMatches = (matches: Match[]) => {
  return matches.map((match, index) => {
    return `---------------------------------- #${index + 1} ${match.type} ------------------------------
    Policy Exception Type: ${match.type}
    DETECTED: ${match.literal} 
    FILE(S) LOCATED: ${match.file}
    Line(s) of code: ${match.lines}`;
  });
};

const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('scanDiff');

  const { steps, commitFrom, commitTo } = action;
  step.log(`Scanning diff: ${commitFrom}:${commitTo}`);
  const netDiff = action.diff ?? steps.find((s) => s.stepName === 'diff')?.content;

  // The net diff hides content added and removed again within the push, so each
  // pushed commit's own changes are scanned as well (only when there is a rule to apply).
  let commitPatches = '';
  if (combineMatches(action.project).length > 0) {
    try {
      commitPatches = await getCommitPatches(action);
    } catch (error: unknown) {
      step.setError(
        `Your push has been blocked because the pushed commits could not be scanned: ${getErrorMessage(error)}`,
      );
      action.addStep(step);
      return action;
    }
    step.log(`Scanning ${action.pushedCommits?.length ?? 0} pushed commit(s) individually`);
  }
  const diff =
    typeof netDiff === 'string' && commitPatches ? `${netDiff}\n${commitPatches}` : netDiff;

  const diffViolations = getDiffViolations(diff, action.project, step);

  if (diffViolations) {
    const formattedMatches = Array.isArray(diffViolations)
      ? formatMatches(diffViolations).join('\n\n')
      : diffViolations;
    const errorMsg = [];
    errorMsg.push(`\n\n\n\nYour push has been blocked.\n`);
    errorMsg.push(`Please ensure your code does not contain sensitive information or URLs.\n\n`);
    errorMsg.push(formattedMatches);
    errorMsg.push('\n');

    step.error = true;
    step.log(`The following diff is illegal: ${commitFrom}:${commitTo}`);
    step.setError(errorMsg.join('\n'));
  }

  action.addStep(step);
  return action;
};

exec.displayName = 'scanDiff.exec';
exec.isCollectible = true;

export { exec };
