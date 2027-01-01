import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CreatedDraftItemResult } from '../interfaces/telegram.interface';

@Injectable()
export class TelegramProjectBoardService {
  private readonly logger = new Logger(TelegramProjectBoardService.name);
  private readonly defaultProjectId = 'PVT_kwHOADkqQ84BosFc'; // Project Board #4 (AI Tasks Flow)

  constructor(private readonly configService: ConfigService) {}

  private getGitHubToken(): string | undefined {
    return (
      this.configService.get<string>('GH_PROJECT_TOKEN')?.trim() ||
      this.configService.get<string>('GITHUB_TOKEN')?.trim()
    );
  }

  private async executeGraphQL<T>(
    token: string,
    query: string,
    variables: Record<string, unknown>,
    failureMessage: string
  ): Promise<T> {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'api-me-telegram-bot',
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!res.ok) {
      const text = await res.text();
      this.logger.error(`GitHub GraphQL request failed (HTTP ${res.status}): ${text}`);
      throw new Error(`${failureMessage}: HTTP ${res.status}`);
    }

    const json = (await res.json()) as any;
    if (json.errors && json.errors.length > 0) {
      const errMsg = json.errors.map((e: any) => e.message).join('; ');
      this.logger.error(`GraphQL mutation errors: ${errMsg}`);
      throw new Error(`GitHub GraphQL mutation error: ${errMsg}`);
    }

    return json.data as T;
  }

  /**
   * Creates a draft issue card directly on the GitHub Project Board #4.
   */
  async createDraftItem(
    title: string,
    body: string,
    projectId: string = this.defaultProjectId
  ): Promise<CreatedDraftItemResult> {
    const token = this.getGitHubToken();

    if (!token) {
      this.logger.warn(
        'GH_PROJECT_TOKEN / GITHUB_TOKEN not configured. Skipping live project item creation.'
      );
      return {
        itemId: 'MOCK_ITEM_ID',
        url: 'https://github.com/users/SergiiVdovareize/projects/4',
      };
    }

    const mutation = `
      mutation AddDraftItem($projectId: ID!, $title: String!, $body: String!) {
        addProjectV2DraftIssue(input: {
          projectId: $projectId
          title: $title
          body: $body
        }) {
          projectItem {
            id
            databaseId
            content {
              ... on DraftIssue {
                id
              }
            }
          }
        }
      }
    `;

    const data = await this.executeGraphQL<any>(
      token,
      mutation,
      { projectId, title, body },
      'Failed to create draft issue'
    );

    const projectItem = data?.addProjectV2DraftIssue?.projectItem;
    const itemId = projectItem?.id || 'MOCK_ITEM_ID';
    const databaseId = projectItem?.databaseId;
    const draftIssueId = projectItem?.content?.id;
    const url = databaseId
      ? `https://github.com/users/SergiiVdovareize/projects/4?pane=issue&itemId=${databaseId}`
      : `https://github.com/users/SergiiVdovareize/projects/4`;

    this.logger.log(
      `Created draft item on Project Board ${projectId}: ${itemId} (databaseId: ${databaseId}) ("${title}")`
    );
    return {
      itemId,
      databaseId,
      draftIssueId,
      url,
    };
  }

  /**
   * Updates an existing draft issue card on the GitHub Project Board.
   */
  async updateDraftItem(draftIssueId: string, title: string, body: string): Promise<void> {
    const token = this.getGitHubToken();

    if (!token) {
      this.logger.warn(
        'GH_PROJECT_TOKEN / GITHUB_TOKEN not configured. Skipping live project item update.'
      );
      return;
    }

    const mutation = `
      mutation UpdateDraftItem($draftIssueId: ID!, $title: String!, $body: String!) {
        updateProjectV2DraftIssue(input: {
          draftIssueId: $draftIssueId
          title: $title
          body: $body
        }) {
          draftIssue {
            id
          }
        }
      }
    `;

    await this.executeGraphQL<any>(
      token,
      mutation,
      { draftIssueId, title, body },
      'Failed to update draft issue'
    );

    this.logger.log(`Updated draft issue ${draftIssueId} ("${title}")`);
  }
}
