import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { AxiosResponse } from 'axios';

export interface TwitchGqlBadge {
  setID: string;
  version: string;
  title: string;
  imageURL: string;
}

export interface TwitchGqlUser {
  id: string;
  login: string;
  displayName: string;
  profileImageURL: string;
  createdAt: string;
  followersCount: number;
  followingCount: number;
  stream?: {
    id: string;
    title: string;
    type: string;
    viewersCount: number;
    createdAt: string;
    game: {
      name: string;
    };
  } | null;
}

export interface TwitchGqlFollowEdge {
  node: TwitchGqlUser;
  followedAt: string;
  cursor: string;
}

export interface TwitchGqlFollowsResponse {
  edges: TwitchGqlFollowEdge[];
  pageInfo: {
    hasNextPage: boolean;
  };
}

/**
 * ВНИМАНИЕ: использует неофициальный internal GQL API Twitch (gql.twitch.tv/gql).
 * Нарушает ToS Twitch. Может сломаться без предупреждения.
 * Используется ТОЛЬКО для функций без официального аналога в Helix:
 *   - getUserBadges (per-user badges in channel)
 *   - getUserFollowsByLogin (публичный список подписок без user token)
 * Задайте TWITCH_GQL_CLIENT_ID в .env если Twitch сменит внутренний ID.
 */
@Injectable()
export class TwitchGraphqlService {
  private readonly logger = new Logger(TwitchGraphqlService.name);
  private readonly GQL_ENDPOINT = 'https://gql.twitch.tv/gql';
  private readonly clientId: string;

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {
    this.clientId =
      this.configService.get<string>('TWITCH_GQL_CLIENT_ID') ?? 'kimne78kx3ncx6brgo4mv6wki5h1ko';
  }

  private get headers() {
    return {
      'Client-ID': this.clientId,
      'Content-Type': 'application/json',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Origin': 'https://twitch.tv',
      'Referer': 'https://twitch.tv/',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Device-Id': 'vibeloot-prod-session',
    };
  }

  async getUserIdByLogin(login: string): Promise<string | null> {
    const user = await this.getUserByLogin(login);
    return user?.id ?? null;
  }

  /**
   * Получает информацию о пользователе Twitch по его логину
   */
  async getUserByLogin(login: string): Promise<TwitchGqlUser | null> {
    const payload = [
      {
        operationName: 'GetUser',
        variables: { login },
        query: `query GetUser($login: String!) {
          user(login: $login) {
            id
            login
            displayName
            profileImageURL(width: 300)
            createdAt
            followers {
              totalCount
            }
            follows {
              totalCount
            }
          }
        }`,
      },
    ];

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.GQL_ENDPOINT, payload, { headers: this.headers }),
      );
      const user = response.data?.[0]?.data?.user;
      if (!user) return null;
      return {
        ...user,
        followersCount: user.followers?.totalCount || 0,
        followingCount: user.follows?.totalCount || 0,
      };
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      this.logger.warn(
        `GQL getUserByLogin("${login}"): HTTP ${status ?? 'unknown'} — ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Получает информацию о пользователе Twitch по его ID
   */
  async getUserById(id: string): Promise<TwitchGqlUser | null> {
    const payload = [
      {
        operationName: 'GetUserById',
        variables: { id },
        query: `query GetUserById($id: ID!) {
          user(id: $id) {
            id
            login
            displayName
            profileImageURL(width: 300)
            createdAt
            followers {
              totalCount
            }
            follows {
              totalCount
            }
          }
        }`,
      },
    ];

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.GQL_ENDPOINT, payload, { headers: this.headers }),
      );
      const user = response.data?.[0]?.data?.user;
      if (!user) return null;
      return {
        ...user,
        followersCount: user.followers?.totalCount || 0,
        followingCount: user.follows?.totalCount || 0,
      };
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      this.logger.warn(
        `GQL getUserById("${id}"): HTTP ${status ?? 'unknown'} — ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Получает список подписок (follows) пользователя по его ID (все страницы)
   */
  async getUserFollows(userId: string): Promise<TwitchGqlFollowsResponse | null> {
    const allEdges: TwitchGqlFollowEdge[] = [];
    let hasNextPage = true;
    let cursor: string | null = null;
    const MAX_PAGES = 25; // Безопасный лимит: 25 страниц по 100 = 2500 подписок
    let pageCount = 0;

    const query = `query FollowingList($id: ID!, $limit: Int, $cursor: Cursor) {
      user(id: $id) {
        follows(first: $limit, after: $cursor) {
          edges {
            node {
              id
              login
              displayName
              profileImageURL(width: 300)
              stream {
                id
                title
                type
                viewersCount
                createdAt
                game {
                  name
                }
              }
            }
            followedAt
            cursor
          }
          pageInfo {
            hasNextPage
          }
        }
      }
    }`;

    try {
      while (hasNextPage && pageCount < MAX_PAGES) {
        const payload = [
          {
            operationName: 'FollowingList',
            variables: { 
              id: userId,
              limit: 100,
              cursor: cursor
            },
            query
          }
        ];

        const response = await firstValueFrom(
          this.httpService.post(this.GQL_ENDPOINT, payload, { headers: this.headers })
        );

        const follows = response.data?.[0]?.data?.user?.follows;
        if (!follows || !follows.edges) break;

        allEdges.push(...follows.edges);
        hasNextPage = follows.pageInfo?.hasNextPage || false;
        
        if (hasNextPage && follows.edges.length > 0) {
          cursor = follows.edges[follows.edges.length - 1].cursor;
        } else {
          hasNextPage = false;
        }
        
        pageCount++;
      }

      return {
        edges: allEdges,
        pageInfo: { hasNextPage: false } // Мы уже собрали всё
      };
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      this.logger.warn(
        `GQL getUserFollows("${userId}"): HTTP ${status ?? 'unknown'} — ${error instanceof Error ? error.message : String(error)}`,
      );
      return allEdges.length > 0 ? { edges: allEdges, pageInfo: { hasNextPage: false } } : null;
    }
  }

  /**
   * Комплексный метод: получает список подписок пользователя по его логину
   */
  async getUserFollowsByLogin(login: string): Promise<TwitchGqlFollowsResponse | null> {
    const userId = await this.getUserIdByLogin(login);
    if (!userId) {
      this.logger.warn(`User ${login} not found via GraphQL`);
      return null;
    }

    return this.getUserFollows(userId);
  }

  /**
   * Получает значки (badges) пользователя в конкретном канале
   */
  async getUserBadges(userId: string, channelLogin: string): Promise<TwitchGqlBadge[]> {
    const payload = [
      {
        operationName: 'GetUserChatBadges',
        variables: { id: userId, channelLogin },
        query: `query GetUserChatBadges($id: ID!, $channelLogin: String!) {
          user(id: $id) {
            id
            badges(channelLogin: $channelLogin) {
              setID
              version
              title
              imageURL(size: MEDIUM)
            }
          }
        }`,
      },
    ];

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.GQL_ENDPOINT, payload, { headers: this.headers })
      ) as AxiosResponse;
      const badges = response.data?.[0]?.data?.user?.badges;
      return Array.isArray(badges) ? badges : [];
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      this.logger.warn(
        `GQL getUserBadges("${userId}", "${channelLogin}"): HTTP ${status ?? 'unknown'} — ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }
}
