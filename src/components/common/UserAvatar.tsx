import React, { useEffect, useMemo, useState } from 'react';
import { AdminUser, ProfileImageMetadata } from '../../data/adminData';
import {
  AvatarPortalContext,
  ProfileImageTarget,
  TeacherScopeSubject,
  evaluateProfileImageVisibility,
} from '../../lib/profileImagePolicy';
import {
  AvatarLoadStatus,
  peekCachedAvatarUrl,
  resolveAuthorizedAvatarUrl,
  subscribeToAvatarUpdates,
} from '../../lib/profileImageService';

export interface UserAvatarProps {
  name: string;
  target?: ProfileImageTarget | null;
  viewer?: Partial<AdminUser> | null;
  portalContext: AvatarPortalContext;
  teacherSubjects?: TeacherScopeSubject[];
  studentScopedSubjects?: TeacherScopeSubject[];
  fallbackAvatarUrl?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  shape?: 'circle' | 'rounded';
  tone?: 'warm' | 'dark' | 'sage' | 'cream';
  className?: string;
  alt?: string;
}

const SIZE_CLASSES: Record<NonNullable<UserAvatarProps['size']>, string> = {
  xs: 'w-7 h-7 text-[11px]',
  sm: 'w-9 h-9 text-xs',
  md: 'w-11 h-11 text-sm',
  lg: 'w-20 h-20 sm:w-22 sm:h-22 text-xl',
  xl: 'w-24 h-24 sm:w-28 sm:h-28 text-2xl',
};

const TONE_CLASSES: Record<NonNullable<UserAvatarProps['tone']>, string> = {
  warm: 'bg-[#EFE3D3] text-[#493222] border-[#E0D2C0]',
  dark: 'bg-[#493222] text-[#FFF9F1] border-[#664A35]',
  sage: 'bg-[#668064]/15 text-[#493222] border-[#668064]/30',
  cream: 'bg-[#FFF9F1] text-[#38271C] border-[#E8D8C8]',
};

export function getAvatarInitials(name: string): string {
  const cleaned = (name || '')
    .replace(/\(cr\)/gi, '')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim();
  if (!cleaned) return 'U';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export const UserAvatar: React.FC<UserAvatarProps> = ({
  name,
  target,
  viewer,
  portalContext,
  teacherSubjects,
  studentScopedSubjects,
  fallbackAvatarUrl,
  size = 'sm',
  shape = 'circle',
  tone = 'warm',
  className = '',
  alt,
}) => {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [loadStatus, setLoadStatus] = useState<AvatarLoadStatus>('empty');
  const [imgFailed, setImgFailed] = useState(false);
  const [avatarSyncTick, setAvatarSyncTick] = useState(0);

  useEffect(() => {
    return subscribeToAvatarUpdates(() => {
      setAvatarSyncTick((tick) => tick + 1);
    });
  }, []);

  const initials = useMemo(() => getAvatarInitials(name), [name]);
  const shapeClass = shape === 'circle' ? 'rounded-full' : 'rounded-xl';
  const sizeClass = SIZE_CLASSES[size];
  const toneClass = TONE_CLASSES[tone];

  const publicId = target?.profileImage?.publicId || '';
  const version = target?.profileImage?.version || 0;
  const targetUid = target?.uid || target?.id || '';
  const targetEmail = target?.email || '';
  const targetClass = target?.assignedClass || '';
  const targetRole = target?.role || '';
  const targetRolesKey = Array.isArray(target?.roles) ? target!.roles.join(',') : '';
  const targetTeacherStatus = target?.teacherStatus || '';
  const targetSubjectsKey = Array.isArray(target?.subjectIds) ? target!.subjectIds.join(',') : '';
  const viewerKey = `${viewer?.uid || ''}:${viewer?.role || ''}:${viewer?.crStatus || ''}:${viewer?.teacherStatus || ''}:${viewer?.assignedClass || ''}:${(viewer?.assignedSubjects || []).join(',')}:${viewer?.status || ''}`;
  const teacherScopeKey = Array.isArray(teacherSubjects)
    ? teacherSubjects.map((s) => `${s.id}:${s.assignedClass || ''}:${s.status || ''}`).join('|')
    : '';
  const studentScopeKey = Array.isArray(studentScopedSubjects)
    ? studentScopedSubjects
        .map((s) => `${s.id || ''}:${s.teacherUid || ''}:${s.teacherEmail || ''}:${s.assignedClass || ''}:${s.status || ''}`)
        .join('|')
    : '';

  const normalizedTarget: ProfileImageTarget = useMemo(
    () =>
      target || {
        uid: targetUid,
        email: targetEmail,
        assignedClass: targetClass,
        profileImage: null,
      },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetUid, targetEmail, targetClass, targetRole, targetRolesKey, targetTeacherStatus, publicId, version, targetSubjectsKey]
  );

  const visibility = useMemo(
    () =>
      evaluateProfileImageVisibility({
        viewer,
        target: normalizedTarget,
        portalContext,
        teacherSubjects,
        studentScopedSubjects,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [viewerKey, normalizedTarget, portalContext, teacherScopeKey, studentScopeKey]
  );

  useEffect(() => {
    let active = true;
    setImgFailed(false);

    if (!visibility.allowed) {
      setResolvedUrl(null);
      setLoadStatus('denied');
      return;
    }

    const syncCachedUrl = peekCachedAvatarUrl({
      viewerUid: viewer?.uid || viewer?.id,
      targetUid,
      publicId,
      version,
      isOwner: visibility.reason === 'owner',
    });

    if (syncCachedUrl) {
      setResolvedUrl(syncCachedUrl);
      setLoadStatus('loaded');
      return;
    }

    if (!publicId) {
      // Optional non-Unsplash legacy fallback URL only when viewer is authorized
      const cleanFallback =
        fallbackAvatarUrl && !fallbackAvatarUrl.includes('images.unsplash.com')
          ? fallbackAvatarUrl
          : null;
      setResolvedUrl(cleanFallback);
      setLoadStatus(cleanFallback ? 'loaded' : 'empty');
      return;
    }

    setLoadStatus('loading');
    resolveAuthorizedAvatarUrl({
      viewer,
      target: normalizedTarget,
      portalContext,
      teacherSubjects,
      studentScopedSubjects,
    })
      .then((res) => {
        if (!active) return;
        setResolvedUrl(res.url);
        setLoadStatus(res.status);
      })
      .catch(() => {
        if (!active) return;
        setResolvedUrl(null);
        setLoadStatus('error');
      });

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibility.allowed, visibility.reason, publicId, version, targetUid, targetEmail, targetClass, targetRole, targetRolesKey, targetTeacherStatus, viewerKey, portalContext, teacherScopeKey, studentScopeKey, fallbackAvatarUrl, avatarSyncTick]);

  const showImage = Boolean(visibility.allowed && resolvedUrl && !imgFailed && loadStatus === 'loaded');
  const showLoadingShimmer = Boolean(visibility.allowed && publicId && loadStatus === 'loading');

  return (
    <div
      className={`relative inline-flex items-center justify-center shrink-0 overflow-hidden border font-bold select-none ${sizeClass} ${shapeClass} ${toneClass} ${className}`}
      aria-label={alt || `${name} profile photo`}
    >
      {showLoadingShimmer && (
        <div className="absolute inset-0 animate-pulse bg-[#E8D8C8]/70" />
      )}
      {showImage ? (
        <img
          src={resolvedUrl!}
          alt={alt || `${name} profile photo`}
          className="w-full h-full object-cover"
          loading="lazy"
          decoding="async"
          onError={() => {
            setImgFailed(true);
            setLoadStatus('error');
          }}
        />
      ) : (
        <span className="relative z-10 tracking-tight leading-none">{initials}</span>
      )}
    </div>
  );
};
