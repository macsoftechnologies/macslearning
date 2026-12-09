import { Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Organization } from '../../modules/organizations/entities/org.entity';
import { decryptSecret } from './crypto.util';

const logger = new Logger('ZoomUtil');

export interface CreateZoomMeetingInput {
  topic: string;
  startTime?: string; // ISO string or YYYY-MM-DDTHH:mm:ss
  durationMinutes?: number;
  fallbackUrl?: string;
}

export interface CreateZoomMeetingResult {
  meetingId: string | null;
  joinUrl: string;
  hostUrl: string | null;
  source: 'ZOOM_API' | 'FALLBACK';
}

function resolveMaybeEncrypted(val?: string): string {
  if (!val) return '';
  try {
    return (val.includes(':') ? decryptSecret(val) : val) || '';
  } catch {
    return val;
  }
}

export async function createZoomMeeting(
  manager: EntityManager,
  organizationId: string,
  input: CreateZoomMeetingInput,
): Promise<CreateZoomMeetingResult> {
  const org = await manager.findOne(Organization, { where: { id: organizationId } }).catch(() => null);
  const cfg = org?.zoomConfig || {};
  const accountId = cfg.accountId || process.env.ZOOM_ACCOUNT_ID || '';
  const clientId = cfg.clientId || process.env.ZOOM_CLIENT_ID || '';
  const clientSecret = resolveMaybeEncrypted(cfg.clientSecret || process.env.ZOOM_CLIENT_SECRET || '');
  const fallbackUrl = input.fallbackUrl || cfg.defaultMeetingUrl || '';

  if (!accountId || !clientId || !clientSecret) {
    return {
      meetingId: null,
      joinUrl: fallbackUrl,
      hostUrl: null,
      source: 'FALLBACK',
    };
  }

  try {
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const tokenRes = await fetch(
      `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
        },
      },
    );

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => '');
      logger.warn(`Zoom OAuth failed (${tokenRes.status}): ${errText}`);
      return { meetingId: null, joinUrl: fallbackUrl, hostUrl: null, source: 'FALLBACK' };
    }

    const tokenJson: any = await tokenRes.json();
    const accessToken = tokenJson?.access_token;
    if (!accessToken) {
      return { meetingId: null, joinUrl: fallbackUrl, hostUrl: null, source: 'FALLBACK' };
    }

    const meetingRes = await fetch('https://api.zoom.us/v2/users/me/meetings', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        topic: input.topic || 'COTR Session',
        type: 2, // Scheduled meeting
        ...(input.startTime ? { start_time: input.startTime } : {}),
        duration: input.durationMinutes || 60,
        settings: {
          join_before_host: true,
          waiting_room: true,
        },
      }),
    });

    if (!meetingRes.ok) {
      const errText = await meetingRes.text().catch(() => '');
      logger.warn(`Zoom meeting creation failed (${meetingRes.status}): ${errText}`);
      return { meetingId: null, joinUrl: fallbackUrl, hostUrl: null, source: 'FALLBACK' };
    }

    const meetingJson: any = await meetingRes.json();
    return {
      meetingId: meetingJson?.id ? String(meetingJson.id) : null,
      joinUrl: meetingJson?.join_url || fallbackUrl,
      hostUrl: meetingJson?.start_url || null,
      source: 'ZOOM_API',
    };
  } catch (err: any) {
    logger.warn(`Zoom API error: ${err?.message || err}`);
    return {
      meetingId: null,
      joinUrl: fallbackUrl,
      hostUrl: null,
      source: 'FALLBACK',
    };
  }
}
