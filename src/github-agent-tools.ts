import { GITHUB_BACKLOG_MAX_RETRIES } from './github-backlog.ts';
import type { PluginToolDeclaration } from '@paperclipai/plugin-sdk';

const repositoryProperty = {
  type: 'string',
  description: 'GitHub repository as owner/repo or https://github.com/owner/repo.'
} as const;

const organizationProperty = {
  type: 'string',
  description: 'GitHub organization login that owns the Projects.'
} as const;



const issueNumberProperty = {
  type: 'integer',
  minimum: 1,
  description: 'GitHub issue number.'
} as const;

const pullRequestNumberProperty = {
  type: 'integer',
  minimum: 1,
  description: 'GitHub pull request number.'
} as const;

const projectIdProperty = {
  type: 'string',
  description: 'GitHub ProjectV2 node id. You can use the id returned by list_organization_projects.'
} as const;

const projectNumberProperty = {
  type: 'integer',
  minimum: 1,
  description: 'GitHub organization project number. Requires organization when projectId is not provided.'
} as const;

const llmModelProperty = {
  type: 'string',
  description: 'Exact LLM name used to draft the GitHub content. Accepted for compatibility; the plugin no longer adds an AI-authorship footer.'
} as const;

const issueTargetSchema = {
  allOf: [
    {
      required: ['repository', 'issueNumber']
    }
  ]
} as const;

const pullRequestTargetSchema = {
  allOf: [
    {
      required: ['repository', 'pullRequestNumber']
    }
  ]
} as const;

const checkRunUpdateProperties = {
  status: {
    type: 'string',
    enum: ['queued', 'in_progress', 'completed'],
    description: 'Check status. Setting conclusion implies completed.'
  },
  conclusion: {
    type: 'string',
    enum: ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required'],
    description: 'Required when status is completed.'
  },
  title: {
    type: 'string',
    description: 'Short output title. Requires summary.'
  },
  summary: {
    type: 'string',
    description: 'Markdown output summary, up to 65535 characters. Requires title.'
  },
  text: {
    type: 'string',
    description: 'Optional longer Markdown output details.'
  },
  detailsUrl: {
    type: 'string',
    description: 'Optional link shown as the check details.'
  },
  externalId: {
    type: 'string',
    description: 'Optional caller reference stored on the check run.'
  }
} as const;

const pullRequestLabelsProperty = {
  type: 'array',
  minItems: 1,
  items: {
    type: 'string',
    minLength: 1
  },
  description: 'Label names.'
} as const;

const organizationProjectTargetSchema = {
  anyOf: [
    {
      required: ['projectId']
    },
    {
      required: ['organization', 'projectNumber']
    }
  ]
} as const;

/** Branches agents may create and push to. Everything else, default branches included, is refused. */
export const GITHUB_AGENT_BRANCH_PREFIX = 'agent/';

export const GITHUB_AGENT_TOOLS: PluginToolDeclaration[] = [
  {
    name: 'search_repository_items',
    displayName: 'Search Repository Items',
    description: 'Search issues and pull requests in a GitHub repository, or in every public repository of an organization, for triage, deduplication and queue care. Each item names its repository.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        repository: repositoryProperty,
        organization: {
          type: 'string',
          description: 'Instead of repository: search every public repository of this organization, such as micronaut-projects.'
        },
        query: {
          type: 'string',
          description: 'Free-text search query.'
        },
        type: {
          type: 'string',
          enum: ['issue', 'pull_request', 'all'],
          description: 'Which item type to search.'
        },
        state: {
          type: 'string',
          enum: ['open', 'closed', 'all'],
          description: 'State filter.'
        },
        author: {
          type: 'string',
          description: 'GitHub login that authored the item.'
        },
        assignee: {
          type: 'string',
          description: 'GitHub login assigned to the item.'
        },
        labels: {
          type: 'array',
          items: {
            type: 'string'
          },
          description: 'Label names that must be present on the item.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum number of results to return.'
        }
      }
    }
  },
  {
    name: 'get_issue',
    displayName: 'Get Issue',
    description: 'Read one GitHub issue with its metadata, author, participants (author plus distinct commenters with their repository association), reviewerCandidates (non-bot owners, members, and collaborators among them, for pull request reviewer routing), assignees, labels, milestone, and linked pull requests.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
      }
    }
  },
  {
    name: 'list_issue_comments',
    displayName: 'List Issue Comments',
    description: 'Read all comments on a GitHub issue so the agent has the full implementation context.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
      }
    }
  },
  {
    name: 'update_issue',
    displayName: 'Update Issue',
    description: 'Update GitHub issue fields such as title, body, state, closure reason, labels, assignees, or milestone.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
        title: {
          type: 'string'
        },
        body: {
          type: 'string',
          description: 'Optional human-facing issue description body. If provided, it must remain non-empty after trimming.'
        },
        llmModel: llmModelProperty,
        state: {
          type: 'string',
          enum: ['open', 'closed']
        },
        stateReason: {
          type: 'string',
          enum: ['completed', 'not_planned', 'duplicate', 'reopened'],
          description: 'Native GitHub state reason. Use completed, not_planned, or duplicate with state=closed; use reopened with state=open.'
        },
        duplicateIssueNumber: {
          type: 'integer',
          minimum: 1,
          description: 'Canonical issue number in the same repository. Required only when stateReason=duplicate.'
        },
        setLabels: {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        addLabels: {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        removeLabels: {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        setAssignees: {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        addAssignees: {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        removeAssignees: {
          type: 'array',
          items: {
            type: 'string'
          }
        },
        milestoneNumber: {
          type: ['integer', 'null'],
          minimum: 1,
          description: 'Milestone number to set, or null to clear the milestone.'
        }
      }
    }
  },
  {
    name: 'assign_to_current_user',
    displayName: 'Assign To Current User',
    description: 'Assign a GitHub issue to the GitHub user authenticated by the saved token, preserving any existing assignees.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
      }
    }
  },
  {
    name: 'add_issue_comment',
    displayName: 'Add Issue Comment',
    description: 'Post a comment on a GitHub issue or pull request. Provide only the human-facing message body; it must remain non-empty after trimming.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['body'],
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
        body: {
          type: 'string',
          minLength: 1,
          description: 'Human-facing comment body. It must remain non-empty after trimming.'
        },
        llmModel: llmModelProperty
      }
    }
  },
  {
    name: 'get_pull_request',
    displayName: 'Get Pull Request',
    description: 'Read one pull request with branch metadata, whether it comes from a fork, labels, requested reviewers and teams, the people whose latest review approves it, the App\'s own reviews (state, commit, time and the start of the body, oldest first), and merge readiness.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
      }
    }
  },
  {
    name: 'update_pull_request',
    displayName: 'Update Pull Request',
    description: 'Edit pull request title, body, base branch, labels, open or close it, or convert between draft and ready for review.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        title: {
          type: 'string'
        },
        body: {
          type: 'string',
          description: 'Optional human-facing pull request description. If provided, it must remain non-empty after trimming.'
        },
        llmModel: llmModelProperty,
        base: {
          type: 'string'
        },
        state: {
          type: 'string',
          enum: ['open', 'closed']
        },
        isDraft: {
          type: 'boolean',
          description: 'True converts the pull request to draft. False marks it ready for review.'
        },
        labels: {
          type: 'array',
          items: {
            type: 'string'
          },
          description: 'Optional replacement label set for the pull request. When provided, the pull request ends up with exactly these labels.'
        }
      }
    }
  },
  {
    name: 'list_pull_request_files',
    displayName: 'List Pull Request Files',
    description: 'List the changed files in a pull request, including additions, deletions, and patches when available.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
      }
    }
  },
  {
    name: 'get_pull_request_checks',
    displayName: 'Get Pull Request Checks',
    description: 'Read CI status for a pull request, including workflow runs, check runs, and commit status contexts.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
      }
    }
  },
  {
    name: 'list_pull_request_review_threads',
    displayName: 'List Pull Request Review Threads',
    description: 'Read review threads on a pull request, including file paths, comments, and resolution state.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
      }
    }
  },
  {
    name: 'reply_to_review_thread',
    displayName: 'Reply To Review Thread',
    description: 'Reply to an existing pull request review thread. Provide only the human-facing body.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['threadId', 'body'],
      properties: {
        threadId: {
          type: 'string',
          description: 'GitHub pull request review thread node id.'
        },
        body: {
          type: 'string',
          minLength: 1,
          description: 'Human-facing reply body. It must remain non-empty after trimming.'
        },
        llmModel: llmModelProperty,
      }
    }
  },
  {
    name: 'resolve_review_thread',
    displayName: 'Resolve Review Thread',
    description: 'Mark a pull request review thread as resolved after addressing the feedback.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['threadId'],
      properties: {
        threadId: {
          type: 'string',
          description: 'GitHub pull request review thread node id.'
        },
      }
    }
  },
  {
    name: 'unresolve_review_thread',
    displayName: 'Unresolve Review Thread',
    description: 'Reopen a previously resolved pull request review thread.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['threadId'],
      properties: {
        threadId: {
          type: 'string',
          description: 'GitHub pull request review thread node id.'
        },
      }
    }
  },
  {
    name: 'request_pull_request_reviewers',
    displayName: 'Request Pull Request Reviewers',
    description: 'Request users or teams to review a pull request.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        userReviewers: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string'
          }
        },
        teamReviewers: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string'
          }
        }
      },
      anyOf: [
        {
          required: ['pullRequestNumber', 'userReviewers']
        },
        {
          required: ['pullRequestNumber', 'teamReviewers']
        }
      ]
    }
  },
  {
    name: 'submit_pull_request_review',
    displayName: 'Submit Pull Request Review',
    description: 'Submit a pull request review as COMMENT, REQUEST_CHANGES or APPROVE, optionally with inline comments on changed lines. APPROVE requires commitId, so the approval applies only to the commit that was reviewed. With APPROVE, riskTier records the risk tier you assessed for that commit, which the risk-tier check then applies (never below its fixed floors). GitHub refuses an approval of a pull request opened by the same identity. Provide only the human-facing body.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['body'],
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        event: {
          type: 'string',
          enum: ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'],
          description: 'Review verdict. Defaults to COMMENT. APPROVE requires commitId.'
        },
        body: {
          type: 'string',
          minLength: 1,
          description: 'Review summary.'
        },
        commitId: {
          type: 'string',
          description: 'Optional head commit SHA the review applies to. GitHub rejects inline comments when this does not match the reviewed diff; omit to review the current head.'
        },
        riskTier: {
          type: 'string',
          enum: ['T0', 'T1', 'T2'],
          description: 'Only with APPROVE: the risk tier you assessed for the reviewed commit from its whole diff. The risk-tier check makes it the pull request\'s tier, up or down, never below its fixed floors.'
        },
        riskTierReason: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Required with riskTier: one sentence on why the diff has that tier, naming what any T2 trigger (path, label, classifier) actually changes.'
        },
        comments: {
          type: 'array',
          maxItems: 50,
          description: 'Optional inline comments. Each one targets a line of the pull request diff.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'line', 'body'],
            properties: {
              path: {
                type: 'string',
                description: 'File path relative to the repository root.'
              },
              line: {
                type: 'integer',
                minimum: 1,
                description: 'Line in the file the comment applies to (the last line for a multi-line comment).'
              },
              side: {
                type: 'string',
                enum: ['LEFT', 'RIGHT'],
                description: 'RIGHT for added or unchanged lines (default), LEFT for deleted lines.'
              },
              startLine: {
                type: 'integer',
                minimum: 1,
                description: 'First line of a multi-line comment.'
              },
              startSide: {
                type: 'string',
                enum: ['LEFT', 'RIGHT'],
                description: 'Side of startLine. Defaults to side.'
              },
              body: {
                type: 'string',
                minLength: 1,
                description: 'Inline comment text.'
              }
            }
          }
        },
        llmModel: llmModelProperty
      }
    }
  },
  {
    name: 'create_check_run',
    displayName: 'Create Check Run',
    description: 'Create a GitHub check run on a pull request head commit, for example an "AI review" check that branch rules can require. Requires GitHub App authentication: GitHub does not let personal tokens write check runs.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      anyOf: [
        { required: ['pullRequestNumber'] },
        { required: ['headSha'] }
      ],
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        headSha: {
          type: 'string',
          description: 'Commit SHA to attach the check to. Defaults to the pull request head commit.'
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Check name shown on the pull request, such as "AI review".'
        },
        ...checkRunUpdateProperties
      }
    }
  },
  {
    name: 'update_check_run',
    displayName: 'Update Check Run',
    description: 'Update a check run created by create_check_run: move it to in_progress, or complete it with a conclusion and summary. Requires GitHub App authentication.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['checkRunId'],
      properties: {
        repository: repositoryProperty,
        checkRunId: {
          type: 'integer',
          minimum: 1,
          description: 'Check run id returned by create_check_run.'
        },
        ...checkRunUpdateProperties
      }
    }
  },
  {
    name: 'add_pull_request_labels',
    displayName: 'Add Pull Request Labels',
    description: 'Add labels to a pull request without touching its other labels.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['labels'],
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        labels: pullRequestLabelsProperty
      }
    }
  },
  {
    name: 'remove_pull_request_labels',
    displayName: 'Remove Pull Request Labels',
    description: 'Remove labels from a pull request. Labels the pull request does not have are ignored.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['labels'],
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        labels: pullRequestLabelsProperty
      }
    }
  },
  {
    name: 'list_organization_projects',
    displayName: 'List Organization Projects',
    description: 'Search or list GitHub organization-level Projects so an agent can choose where to associate pull requests.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['organization'],
      properties: {
        organization: organizationProperty,
        includeClosed: {
          type: 'boolean',
          description: 'Include closed Projects in the results. Defaults to false.'
        },
        query: {
          type: 'string',
          description: 'Optional free-text filter matched against project titles and descriptions after loading the organization projects.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of projects to return.'
        }
      }
    }
  },
  {
    name: 'add_pull_request_to_project',
    displayName: 'Add Pull Request To Project',
    description: 'Associate a GitHub pull request with an organization-level GitHub Project.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      allOf: [pullRequestTargetSchema, organizationProjectTargetSchema],
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        projectId: projectIdProperty,
        organization: organizationProperty,
        projectNumber: projectNumberProperty
      }
    }
  },
  {
    name: 'upload_pull_request_asset',
    displayName: 'Upload Pull Request Asset',
    description: 'Upload a PR-visible asset such as an image, PDF, log, archive, or report to a non-merge artifact branch and return durable markdown that can be embedded in the PR body.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['fileName'],
      allOf: [pullRequestTargetSchema],
      anyOf: [
        { required: ['contentBase64'] },
        { required: ['dataUrl'] }
      ],
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        fileName: {
          type: 'string',
          description: 'Asset filename. The plugin sanitizes it and preserves a safe extension.'
        },
        label: {
          type: 'string',
          description: 'Human-readable link text for the returned Markdown. Defaults to the sanitized filename.'
        },
        alt: {
          type: 'string',
          description: 'Backward-compatible alias for label, useful as image alt text.'
        },
        caption: {
          type: 'string',
          description: 'Optional human-facing caption returned with the uploaded asset metadata.'
        },
        contentBase64: {
          type: 'string',
          description: 'Base64-encoded asset bytes. Assets are limited to 10 MiB.'
        },
        dataUrl: {
          type: 'string',
          description: 'Alternative base64 data URL input such as data:application/pdf;base64,... or data:image/png;base64,... .'
        },
        mimeType: {
          type: 'string',
          description: 'Optional MIME type such as application/pdf or image/png. If omitted, the plugin infers common types from fileName and otherwise uses application/octet-stream.'
        },
        artifactBranch: {
          type: 'string',
          description: 'Optional artifact branch name. Defaults to paperclip-artifacts-pr-<pullRequestNumber>.'
        }
      }
    }
  },
  {
    name: 'remember_memory',
    displayName: 'Remember',
    description: 'Save a short note to the company memory that every agent shares, such as a repository convention, a known flaky test, or a reviewer preference. Saving the same repository and topic again replaces the note. Keep notes factual and specific; never store secrets or personal data.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['topic', 'content'],
      properties: {
        repository: {
          type: 'string',
          description: 'GitHub repository as owner/repo the note applies to. Omit for a company-wide note.'
        },
        topic: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Short title that identifies the note, such as "flaky test: HttpClientSpec".'
        },
        content: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: 'The note itself.'
        },
        tags: {
          type: 'array',
          maxItems: 10,
          items: { type: 'string' },
          description: 'Optional tags, such as "review", "triage" or "ci".'
        }
      }
    }
  },
  {
    name: 'recall_memories',
    displayName: 'Recall',
    description: 'Look up notes in the shared company memory. Returns notes for the repository plus company-wide notes, best matches first. Call it before starting work on a repository, with a few keywords.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Keywords matched against note topics, tags and content. Omit to get the most recent notes.'
        },
        repository: {
          type: 'string',
          description: 'GitHub repository as owner/repo. Company-wide notes are always included.'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only return notes with at least one of these tags.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum number of notes. Defaults to 10.'
        }
      }
    }
  },
  {
    name: 'forget_memory',
    displayName: 'Forget',
    description: 'Remove a note from the shared company memory when it is wrong or no longer true.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['topic'],
      properties: {
        repository: {
          type: 'string',
          description: 'Repository of the note as owner/repo. Omit for a company-wide note.'
        },
        topic: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Topic of the note to remove.'
        }
      }
    }
  },
  {
    name: 'push_branch_files',
    displayName: 'Push Branch Files',
    description: `Commit file changes to one of your agent branches ('<app slug>/*' when the plugin uses a GitHub App, else '${GITHUB_AGENT_BRANCH_PREFIX}*') as the GitHub App, creating the branch from baseBranch when it does not exist. Refuses other branches, paths outside the repository and .github/workflows.`,
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'branch', 'message', 'files'],
      properties: {
        repository: repositoryProperty,
        branch: {
          type: 'string',
          description: `Branch to push to. Must start with the agent branch prefix: '<app slug>/' with a GitHub App (for example cliponaut/issue-123), else ${GITHUB_AGENT_BRANCH_PREFIX}.`
        },
        baseBranch: {
          type: 'string',
          description: 'Branch to start from when the branch does not exist yet. Required then, ignored otherwise.'
        },
        expectedHeadSha: {
          type: 'string',
          description: 'When given, the push is refused unless the branch is still at this commit, so a concurrent push is not overwritten.'
        },
        mergeBranch: {
          type: 'string',
          description: 'Makes the commit a merge of this branch (such as the pull request base) into the existing branch, for a pull request that conflicts or is behind. The commit is mergeBranch plus files, so files must hold the merged content of every file the branch changes against mergeBranch; the push is refused when one is missing.'
        },
        message: {
          type: 'string',
          minLength: 1,
          description: 'Commit message.'
        },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
              path: { type: 'string', description: 'Repository-relative path.' },
              content: { type: 'string', description: 'The whole new UTF-8 content of the file.' },
              delete: { type: 'boolean', description: 'True removes the file. Then content must be absent.' }
            }
          }
        }
      }
    }
  },
  {
    name: 'create_pull_request',
    displayName: 'Create Pull Request',
    description: `Open a pull request from one of your agent branches ('<app slug>/*', else '${GITHUB_AGENT_BRANCH_PREFIX}*') of the same repository.`,
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'head', 'base', 'title', 'body'],
      properties: {
        repository: repositoryProperty,
        head: { type: 'string', description: `Branch with the changes. Must start with the agent branch prefix ('<app slug>/', else ${GITHUB_AGENT_BRANCH_PREFIX}).` },
        base: { type: 'string', description: 'Branch to merge into.' },
        title: { type: 'string', minLength: 1 },
        body: { type: 'string', minLength: 1, description: 'Pull request description.' },
        llmModel: llmModelProperty,
        draft: { type: 'boolean', description: 'Open as a draft. Defaults to false.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Labels to add once it is open.' }
      }
    }
  },
  {
    name: 'delete_agent_branch',
    displayName: 'Delete Agent Branch',
    description: `Delete one of your agent branches ('<app slug>/*', else '${GITHUB_AGENT_BRANCH_PREFIX}*'; legacy '${GITHUB_AGENT_BRANCH_PREFIX}*' branches are accepted too) of the repository that is no longer needed, such as a reproduction that did not reproduce or a fix that was abandoned, so no branches are left behind. Refuses other branches and a branch that an open pull request uses. Deleting a branch that is already gone succeeds.`,
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'branch'],
      properties: {
        repository: repositoryProperty,
        branch: { type: 'string', description: `Branch to delete. Must start with the agent branch prefix or ${GITHUB_AGENT_BRANCH_PREFIX}.` }
      }
    }
  },
  {
    name: 'approve_pull_request_workflows',
    displayName: 'Approve Fork Pull Request Workflows',
    description: 'Approve the workflow runs that GitHub holds for approval on a pull request from a fork (first-time contributors). A fixed gate refuses, and approves nothing, when the pull request changes CI definitions (.github/), Gradle build files, gradle/, buildSrc/, the wrapper, scripts or binaries, or more than 100 files or 2000 lines; the reasons are returned so a maintainer can decide. Read the diff yourself first: the gate is the floor, not the whole check.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'pullRequestNumber'],
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty
      }
    }
  },
  {
    name: 'sync_private_mirror',
    displayName: 'Sync Private Repository Mirror',
    description: 'Bring the worker\'s read-only mirror of a private repository up to date (every branch, pull request head and tag) and return its path, which the agent\'s sandbox can mount read-only. The worker fetches with the App\'s token itself, so no token reaches the agent. Only repositories the plugin config lists in githubReadTokenRepositoriesByCompanyId are mirrored. Waits up to waitSeconds; while the status is syncing, call again.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository'],
      properties: {
        repository: repositoryProperty,
        waitSeconds: { type: 'integer', minimum: 0, maximum: 20, description: 'How long to wait for the sync, at most 20 seconds. Defaults to 20. A first sync of a large repository takes minutes: keep calling until the status is ready.' }
      }
    }
  },
  {
    name: 'run_in_sandbox',
    displayName: 'Run In Build Sandbox',
    description: 'Run Gradle tasks for one commit of the repository in a fresh, network-restricted build sandbox, and wait up to waitSeconds for the result: status (queued, running, passed, failed, error, timeout), exit code, failed tests and the end of the log. Push the code to one of your agent branches first; the sandbox runs what is on GitHub.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'ref', 'tasks'],
      properties: {
        repository: repositoryProperty,
        ref: { type: 'string', description: 'A full commit SHA, or a branch name the plugin resolves to its head commit.' },
        tasks: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' }, description: 'Gradle tasks, such as test or :micronaut-serde-jackson:test.' },
        tests: { type: 'array', maxItems: 8, items: { type: 'string' }, description: 'Optional --tests filters, such as io.micronaut.serde.RecordSpec or *RecordSpec.' },
        waitSeconds: { type: 'integer', minimum: 0, maximum: 20, description: 'How long to wait for the result, at most 20 seconds (a tool call ends after 30). Defaults to 20. Builds take minutes: keep calling get_sandbox_run until the status is no longer queued or running.' }
      }
    }
  },
  {
    name: 'retry_later',
    displayName: 'Retry Later',
    description: `Hand an issue back to your backlog when an infrastructure failure, not the issue, stopped your work: the build sandbox errored, timed out or could not download dependencies, or GitHub or the runner was unreachable. A later hourly backlog run wakes you on it again, at most ${GITHUB_BACKLOG_MAX_RETRIES} times per issue; then the answer says no retries are left and the issue goes to a maintainer. Write nothing on GitHub about the failure while retries remain.`,
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'issueNumber', 'reason'],
      properties: {
        repository: repositoryProperty,
        issueNumber: { type: 'integer', minimum: 1 },
        reason: { type: 'string', minLength: 1, maxLength: 500, description: 'What failed, for the plugin log, such as "sandbox run abc errored: PKIX path building failed downloading Gradle".' }
      }
    }
  },
  {
    name: 'requeue_for_agent',
    displayName: 'Requeue For Agent',
    description: 'Wake the agent of another route on an item that stalled with it, such as a status: validated issue no pull request picked up or an agent pull request whose CI stayed red. The item must still match that route, and each item is requeued at most once per route: when the answer says it was requeued before, hand it to a person instead.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['repository', 'number', 'routeId', 'reason'],
      properties: {
        repository: repositoryProperty,
        number: { type: 'integer', minimum: 1, description: 'The issue or pull request number.' },
        routeId: { type: 'string', minLength: 1, maxLength: 64, description: 'The id of an issues or ci_completed route, such as fix-validated-issue or fix-ci.' },
        reason: { type: 'string', minLength: 1, maxLength: 300, description: 'One line on what stalled, shown to the woken agent, such as "status: validated for 9 days and no pull request links it".' }
      }
    }
  },
  {
    name: 'get_sandbox_run',
    displayName: 'Get Build Sandbox Run',
    description: 'Read a build sandbox run started with run_in_sandbox, waiting up to waitSeconds for it to finish.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        waitSeconds: { type: 'integer', minimum: 0, maximum: 20, description: 'At most 20 seconds; defaults to 20. Call again while the status is queued or running.' }
      }
    }
  }
];


export function getGitHubAgentToolDeclaration(name: string): PluginToolDeclaration {
  const declaration = GITHUB_AGENT_TOOLS.find((entry) => entry.name === name);
  if (!declaration) {
    throw new Error(`Unknown GitHub agent tool declaration: ${name}`);
  }

  return declaration;
}
