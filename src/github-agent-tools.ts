import type { PluginToolDeclaration } from '@paperclipai/plugin-sdk';

const repositoryProperty = {
  type: 'string',
  description: 'GitHub repository as owner/repo or https://github.com/owner/repo. Omit when the current Paperclip project has exactly one mapped repository.'
} as const;

const organizationProperty = {
  type: 'string',
  description: 'GitHub organization login that owns the Projects.'
} as const;

const paperclipIssueIdProperty = {
  type: 'string',
  description: 'Paperclip issue id used to infer the linked GitHub issue and repository when available.'
} as const;

const followThroughAssigneeAgentIdProperty = {
  type: ['string', 'null'],
  description: 'Optional durable Paperclip agent owner for actionable follow-through on this linked pull request. The agent must belong to the authenticated company. Pass null to clear an existing owner.'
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
  description: 'Exact LLM name used to draft the GitHub content. When provided, the plugin includes it in the mandatory AI-authorship footer.'
} as const;

const issueTargetSchema = {
  anyOf: [
    {
      required: ['paperclipIssueId']
    },
    {
      required: ['issueNumber']
    }
  ]
} as const;

const pullRequestTargetSchema = {
  anyOf: [
    {
      required: ['paperclipIssueId']
    },
    {
      required: ['pullRequestNumber']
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
    description: 'Optional link shown as the check details, such as the Paperclip issue.'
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

export const GITHUB_AGENT_TOOLS: PluginToolDeclaration[] = [
  {
    name: 'search_repository_items',
    displayName: 'Search Repository Items',
    description: 'Search issues and pull requests in a GitHub repository for triage and deduplication.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        repository: repositoryProperty,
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
        paperclipIssueId: paperclipIssueIdProperty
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
        paperclipIssueId: paperclipIssueIdProperty
      }
    }
  },
  {
    name: 'update_issue',
    displayName: 'Update Issue',
    description: 'Update GitHub issue fields such as title, body, state, closure reason, labels, assignees, or milestone. When a non-empty body is provided, the plugin appends an AI-authorship footer and includes llmModel when supplied.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
        paperclipIssueId: paperclipIssueIdProperty,
        title: {
          type: 'string'
        },
        body: {
          type: 'string',
          description: 'Optional human-facing issue description body. If provided, it must remain non-empty after trimming and removing any existing AI footer.'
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
        paperclipIssueId: paperclipIssueIdProperty
      }
    }
  },
  {
    name: 'add_issue_comment',
    displayName: 'Add Issue Comment',
    description: 'Post a comment on a GitHub issue or pull request. Provide only the human-facing message body; it must remain non-empty after trimming and removing any existing AI footer. The plugin appends the required AI-authorship footer and includes llmModel when supplied.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['body'],
      ...issueTargetSchema,
      properties: {
        repository: repositoryProperty,
        issueNumber: issueNumberProperty,
        paperclipIssueId: paperclipIssueIdProperty,
        body: {
          type: 'string',
          minLength: 1,
          description: 'Human-facing comment body without the AI footer. It must remain non-empty after trimming and removing any existing AI footer.'
        },
        llmModel: llmModelProperty
      }
    }
  },
  {
    name: 'create_pull_request',
    displayName: 'Create Pull Request',
    description: 'Publish the local branch at the exact requested commit, verify the remote branch, then create and link a GitHub pull request in one operation. Optional labels and reviewer requests are applied right after creation and reported back; a failure in those follow-up steps does not undo the pull request. The GitHub credential remains inside the trusted plugin worker. When a non-empty body is provided, the plugin appends an AI-authorship footer and includes llmModel when supplied.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paperclipIssueId', 'head', 'headCommitSha', 'base', 'title'],
      properties: {
        repository: {
          type: 'string',
          description: 'Target GitHub repository as owner/repo or https://github.com/owner/repo. It may be outside Paperclip repository mappings. Omit only when the issue project has exactly one mapped repository.'
        },
        workspaceRelativePath: {
          type: 'string',
          description: 'Optional path to the local Git checkout, relative to the trusted issue execution workspace. Use this when a general-purpose workspace contains the target repository in a subdirectory.'
        },
        paperclipIssueId: {
          type: 'string',
          description: 'Paperclip issue id used to resolve the trusted execution workspace and durable pull-request link.'
        },
        followThroughAssigneeAgentId: followThroughAssigneeAgentIdProperty,
        head: {
          type: 'string',
          description: 'Plain local branch name to publish. Owner-qualified branches and arbitrary refspecs are rejected.'
        },
        headCommitSha: {
          type: 'string',
          pattern: '^[0-9a-fA-F]{40}$',
          description: 'Full 40-character commit SHA that must equal the exact local branch tip and the verified remote branch tip.'
        },
        base: {
          type: 'string',
          description: 'Base branch name.'
        },
        title: {
          type: 'string'
        },
        body: {
          type: 'string',
          description: 'Optional human-facing pull request description. If provided, it must remain non-empty after trimming and removing any existing AI footer.'
        },
        llmModel: llmModelProperty,
        draft: {
          type: 'boolean'
        },
        labels: {
          type: 'array',
          items: {
            type: 'string'
          },
          description: 'Optional GitHub labels to add to the new pull request, for example the approved `type:` label. Labels are applied after the pull request is created; failures are returned as warnings.'
        },
        userReviewers: {
          type: 'array',
          items: {
            type: 'string'
          },
          description: 'Optional GitHub user logins to request as reviewers right after creation, for example the linked issue author when they are not the pull request author. Failures are returned as warnings.'
        },
        teamReviewers: {
          type: 'array',
          items: {
            type: 'string'
          },
          description: 'Optional GitHub team slugs to request as reviewers right after creation. Failures are returned as warnings.'
        }
      }
    }
  },
  {
    name: 'get_pull_request',
    displayName: 'Get Pull Request',
    description: 'Read one pull request with branch metadata, review summary, and merge readiness.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        paperclipIssueId: paperclipIssueIdProperty
      }
    }
  },
  {
    name: 'update_pull_request',
    displayName: 'Update Pull Request',
    description: 'Edit pull request title, body, base branch, labels, open or close it, or convert between draft and ready for review. When a non-empty body is provided, the plugin appends an AI-authorship footer and includes llmModel when supplied.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        paperclipIssueId: paperclipIssueIdProperty,
        title: {
          type: 'string'
        },
        body: {
          type: 'string',
          description: 'Optional human-facing pull request description. If provided, it must remain non-empty after trimming and removing any existing AI footer.'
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
        paperclipIssueId: paperclipIssueIdProperty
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
        paperclipIssueId: paperclipIssueIdProperty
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
        paperclipIssueId: paperclipIssueIdProperty
      }
    }
  },
  {
    name: 'reply_to_review_thread',
    displayName: 'Reply To Review Thread',
    description: 'Reply to an existing pull request review thread. Provide only the human-facing body; the plugin appends the required AI-authorship footer and includes llmModel when supplied.',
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
          description: 'Human-facing reply body without the AI footer. It must remain non-empty after trimming and removing any existing AI footer.'
        },
        llmModel: llmModelProperty,
        paperclipIssueId: paperclipIssueIdProperty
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
        paperclipIssueId: paperclipIssueIdProperty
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
        paperclipIssueId: paperclipIssueIdProperty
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
        paperclipIssueId: paperclipIssueIdProperty,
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
          required: ['paperclipIssueId', 'userReviewers']
        },
        {
          required: ['paperclipIssueId', 'teamReviewers']
        },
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
    description: 'Submit a pull request review as COMMENT or REQUEST_CHANGES, optionally with inline comments on changed lines. Approving is not supported: approval stays with human reviewers. Provide only the human-facing body; the plugin appends the required AI-authorship footer and includes llmModel when supplied.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['body'],
      ...pullRequestTargetSchema,
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        paperclipIssueId: paperclipIssueIdProperty,
        event: {
          type: 'string',
          enum: ['COMMENT', 'REQUEST_CHANGES'],
          description: 'Review verdict. Defaults to COMMENT. APPROVE is deliberately not accepted.'
        },
        body: {
          type: 'string',
          minLength: 1,
          description: 'Review summary without the AI footer.'
        },
        commitId: {
          type: 'string',
          description: 'Optional head commit SHA the review applies to. GitHub rejects inline comments when this does not match the reviewed diff; omit to review the current head.'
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
    description: 'Create a GitHub check run on a pull request head commit, for example an "AI first pass" check that branch rules can require. Requires GitHub App authentication: GitHub does not let personal tokens write check runs.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      anyOf: [
        { required: ['paperclipIssueId'] },
        { required: ['pullRequestNumber'] },
        { required: ['headSha'] }
      ],
      properties: {
        repository: repositoryProperty,
        pullRequestNumber: pullRequestNumberProperty,
        paperclipIssueId: paperclipIssueIdProperty,
        headSha: {
          type: 'string',
          description: 'Commit SHA to attach the check to. Defaults to the pull request head commit.'
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Check name shown on the pull request, such as "AI first pass".'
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
        paperclipIssueId: paperclipIssueIdProperty,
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
        paperclipIssueId: paperclipIssueIdProperty,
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
        paperclipIssueId: paperclipIssueIdProperty,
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
        paperclipIssueId: paperclipIssueIdProperty,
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
        paperclipIssueId: paperclipIssueIdProperty,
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
    name: 'link_github_item',
    displayName: 'Link GitHub Item',
    description: 'Link a Paperclip issue to a GitHub issue or pull request so GitHub Sync can monitor status even when the repository is not mapped to a Paperclip project.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'paperclipIssueId'],
      anyOf: [
        {
          required: ['reference']
        },
        {
          required: ['issueNumber']
        },
        {
          required: ['pullRequestNumber']
        },
        {
          required: ['pullRequestUrl']
        }
      ],
      properties: {
        kind: {
          type: 'string',
          enum: ['issue', 'pull_request'],
          description: 'Whether to link a GitHub issue or pull request.'
        },
        paperclipIssueId: {
          type: 'string',
          description: 'Paperclip issue id that should receive the GitHub link.'
        },
        repository: {
          type: 'string',
          description: 'GitHub repository as owner/repo or https://github.com/owner/repo. Required when using a number instead of a full GitHub URL and the Paperclip issue project is not mapped to that repository.'
        },
        reference: {
          type: 'string',
          description: 'GitHub issue or pull request number, or a full GitHub issue or pull request URL.'
        },
        issueNumber: issueNumberProperty,
        pullRequestNumber: pullRequestNumberProperty,
        pullRequestUrl: {
          type: 'string',
          description: 'Full GitHub pull request URL.'
        },
        followThroughAssigneeAgentId: followThroughAssigneeAgentIdProperty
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
    name: 'get_issue_interaction_summary',
    displayName: 'Get Issue Interaction Summary',
    description: 'Return a deterministic, sanitized interaction summary for one Paperclip issue over a maximum 30-day [from,to) UTC range.',
    parametersSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paperclipIssueId'],
      properties: {
        paperclipIssueId: {
          type: 'string',
          description: 'Paperclip issue id in the authenticated tool run company.'
        },
        from: {
          type: 'string',
          description: 'Optional inclusive ISO timestamp. Defaults to 30 days before to.'
        },
        to: {
          type: 'string',
          description: 'Optional exclusive ISO timestamp. Defaults to the current time.'
        }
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
