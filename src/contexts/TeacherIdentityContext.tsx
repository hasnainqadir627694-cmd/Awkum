import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { AdminUser, ProfileImageMetadata } from '../data/adminData';
import { AssignmentItem, SubjectInfo } from '../data/portalData';
import { RecurringSchedule } from '../lib/scheduleEngine';
import {
  ProfileImageTarget,
  TeacherScopeSubject,
  normalizeEmailKey,
} from '../lib/profileImagePolicy';
import { invalidateProfileImageCacheForUid } from '../lib/profileImageService';

export interface TeacherDirectoryRecord {
  uid: string;
  name?: string;
  department?: string;
  teacherStatus?: 'active' | 'revoked' | 'none';
  profileImage?: ProfileImageMetadata | null;
  updatedAt?: string;
}

export interface ResolveTeacherTargetInput {
  teacherUid?: string | null;
  subjectId?: string | null;
  teacherEmail?: string | null;
  teacherName?: string | null;
}

export interface TeacherIdentityContextValue {
  viewer: Partial<AdminUser> | null;
  studentScopedSubjects: TeacherScopeSubject[];
  teacherProfilesByUid: Record<string, TeacherDirectoryRecord>;
  resolveTeacherTarget: (input: ResolveTeacherTargetInput) => ProfileImageTarget | null;
  resolveTeacherName: (input: ResolveTeacherTargetInput) => string;
}

const TeacherIdentityContext = createContext<TeacherIdentityContextValue | null>(null);

interface TeacherIdentityProviderProps {
  viewer: Partial<AdminUser> | null;
  subjects: SubjectInfo[];
  publishedSchedule?: RecurringSchedule | null;
  assignments?: AssignmentItem[];
  children: React.ReactNode;
}

/**
 * Resolves a teacher's canonical UID using strict priority:
 * 1. Explicit teacherUid stored on the schedule/subject/assignment record
 * 2. Authoritative subject record's teacherUid
 * 3. Email lookup across authoritative subject records (ONLY when teacherUid is absent)
 * Never resolves by display name alone.
 */
export function resolveCanonicalTeacherUid(
  input: ResolveTeacherTargetInput,
  subjectsById: Map<string, SubjectInfo>,
  uidByEmail: Map<string, string>
): string {
  const directUid = (input.teacherUid || '').trim();
  if (directUid) return directUid;

  const sid = (input.subjectId || '').trim();
  if (sid) {
    const subj = subjectsById.get(sid) || subjectsById.get(sid.toLowerCase());
    if (subj?.teacherUid?.trim()) {
      return subj.teacherUid.trim();
    }
    const subjEmail = normalizeEmailKey(subj?.teacherEmail);
    if (subjEmail && uidByEmail.has(subjEmail)) {
      return uidByEmail.get(subjEmail)!;
    }
  }

  const emailKey = normalizeEmailKey(input.teacherEmail);
  if (emailKey && uidByEmail.has(emailKey)) {
    return uidByEmail.get(emailKey)!;
  }

  return '';
}

export const TeacherIdentityProvider: React.FC<TeacherIdentityProviderProps> = ({
  viewer,
  subjects,
  publishedSchedule,
  assignments = [],
  children,
}) => {
  const [teacherProfilesByUid, setTeacherProfilesByUid] = useState<
    Record<string, TeacherDirectoryRecord>
  >({});
  const previousVersionsRef = useRef<Record<string, string>>({});

  const { subjectsById, uidByEmail, studentScopedSubjects, trackedTeacherUidsKey } = useMemo(() => {
    const subMap = new Map<string, SubjectInfo>();
    const emailMap = new Map<string, string>();
    const uidSet = new Set<string>();
    const scoped: TeacherScopeSubject[] = [];

    const fallbackStudentClass = viewer?.assignedClass || '';

    for (const s of subjects) {
      if (s.id) {
        subMap.set(s.id, s);
        subMap.set(s.id.toLowerCase(), s);
      }
      if (s.code) {
        const lowerCode = s.code.toLowerCase();
        if (!subMap.has(lowerCode)) {
          subMap.set(lowerCode, s);
        }
      }
      const cleanUid = (s.teacherUid || '').trim();
      const cleanEmail = normalizeEmailKey(s.teacherEmail);
      if (cleanUid) {
        uidSet.add(cleanUid);
        if (cleanEmail && !emailMap.has(cleanEmail)) {
          emailMap.set(cleanEmail, cleanUid);
        }
      }

      if (cleanUid || cleanEmail) {
        scoped.push({
          id: s.id,
          name: s.name,
          code: s.code,
          assignedClass: s.assignedClass || fallbackStudentClass,
          teacherUid: cleanUid || undefined,
          teacherEmail: cleanEmail || undefined,
          status: 'Assigned',
        });
      }
    }

    if (publishedSchedule && Array.isArray(publishedSchedule.items)) {
      for (const item of publishedSchedule.items) {
        const cleanUid = (item.teacherUid || '').trim();
        const cleanEmail = normalizeEmailKey(item.teacherEmail);
        if (cleanUid) {
          uidSet.add(cleanUid);
          if (cleanEmail && !emailMap.has(cleanEmail)) {
            emailMap.set(cleanEmail, cleanUid);
          }
        }
        const resolvedItemUid =
          cleanUid ||
          (item.subjectId ? subMap.get(item.subjectId)?.teacherUid?.trim() : undefined) ||
          (cleanEmail ? emailMap.get(cleanEmail) : undefined);

        if (resolvedItemUid || cleanEmail) {
          scoped.push({
            id: item.subjectId,
            name: item.subjectName,
            code: item.subjectCode || item.code,
            assignedClass: publishedSchedule.classId || fallbackStudentClass,
            teacherUid: resolvedItemUid || undefined,
            teacherEmail: cleanEmail || undefined,
            status: 'Assigned',
          });
        }
      }
    }

    for (const asg of assignments) {
      const cleanUid = (asg.teacherUid || '').trim();
      const cleanEmail = normalizeEmailKey(asg.teacherEmail);
      if (cleanUid) {
        uidSet.add(cleanUid);
        if (cleanEmail && !emailMap.has(cleanEmail)) {
          emailMap.set(cleanEmail, cleanUid);
        }
      }
    }

    const sortedUids = Array.from(uidSet).filter(Boolean).sort();
    return {
      subjectsById: subMap,
      uidByEmail: emailMap,
      studentScopedSubjects: scoped,
      trackedTeacherUidsKey: sortedUids.join('|'),
    };
  }, [subjects, publishedSchedule, assignments, viewer?.assignedClass]);

  // Single batched real-time listener per <=30 teacher UIDs (zero N+1 / zero per-avatar listeners)
  useEffect(() => {
    if (!db || !viewer?.uid || !trackedTeacherUidsKey) {
      setTeacherProfilesByUid({});
      return;
    }

    const uids = trackedTeacherUidsKey.split('|').filter(Boolean);
    if (uids.length === 0) {
      setTeacherProfilesByUid({});
      return;
    }

    const chunks: string[][] = [];
    for (let i = 0; i < uids.length; i += 30) {
      chunks.push(uids.slice(i, i + 30));
    }

    const unsubscribers = chunks.map((chunk) => {
      const q = query(collection(db, 'teacherProfiles'), where('uid', 'in', chunk));
      return onSnapshot(
        q,
        (snapshot) => {
          setTeacherProfilesByUid((prev) => {
            const next = { ...prev };
            const seenInChunk = new Set<string>();

            snapshot.forEach((docSnap) => {
              if (!docSnap.exists()) return;
              const data = docSnap.data();
              const uid = String(data.uid || docSnap.id).trim();
              if (!uid) return;
              seenInChunk.add(uid);

              const profileImage = (data.profileImage ?? null) as ProfileImageMetadata | null;
              const versionToken = profileImage?.publicId
                ? `${profileImage.version || 1}:${profileImage.publicId}`
                : 'none';
              const prevToken = previousVersionsRef.current[uid];
              if (prevToken && prevToken !== versionToken) {
                invalidateProfileImageCacheForUid(
                  uid,
                  profileImage?.publicId
                    ? `${uid}::v${profileImage.version || 1}::${profileImage.publicId}`
                    : undefined
                );
              }
              previousVersionsRef.current[uid] = versionToken;

              next[uid] = {
                uid,
                name: data.name || undefined,
                department: data.department || undefined,
                teacherStatus: data.teacherStatus || 'active',
                profileImage,
                updatedAt: data.updatedAt || undefined,
              };
            });

            for (const uid of chunk) {
              if (!seenInChunk.has(uid) && next[uid]) {
                delete next[uid];
              }
            }
            return next;
          });
        },
        (err) => {
          console.info('[TeacherIdentityContext] teacherProfiles sync notice:', err.message);
        }
      );
    });

    return () => {
      unsubscribers.forEach((unsub) => {
        try {
          unsub();
        } catch {}
      });
    };
  }, [viewer?.uid, trackedTeacherUidsKey]);

  const value = useMemo<TeacherIdentityContextValue>(() => {
    const resolveTeacherTarget = (input: ResolveTeacherTargetInput): ProfileImageTarget | null => {
      const canonicalUid = resolveCanonicalTeacherUid(input, subjectsById, uidByEmail);
      const matchedSubject = input.subjectId
        ? subjectsById.get(input.subjectId) || subjectsById.get(input.subjectId.toLowerCase())
        : undefined;
      const email = normalizeEmailKey(input.teacherEmail || matchedSubject?.teacherEmail);

      if (!canonicalUid && !email) {
        return null;
      }

      const dirRecord = canonicalUid ? teacherProfilesByUid[canonicalUid] : undefined;
      const teacherStatus = dirRecord?.teacherStatus || 'active';

      return {
        uid: canonicalUid || undefined,
        email: email || undefined,
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus,
        assignedClass: matchedSubject?.assignedClass || viewer?.assignedClass,
        profileImage: dirRecord?.profileImage ?? null,
      };
    };

    const resolveTeacherName = (input: ResolveTeacherTargetInput): string => {
      const canonicalUid = resolveCanonicalTeacherUid(input, subjectsById, uidByEmail);
      const dirRecord = canonicalUid ? teacherProfilesByUid[canonicalUid] : undefined;
      if (dirRecord?.name?.trim()) return dirRecord.name.trim();
      if (input.teacherName?.trim()) return input.teacherName.trim();
      const matchedSubject = input.subjectId
        ? subjectsById.get(input.subjectId) || subjectsById.get(input.subjectId.toLowerCase())
        : undefined;
      return matchedSubject?.teacher || 'Faculty Instructor';
    };

    return {
      viewer,
      studentScopedSubjects,
      teacherProfilesByUid,
      resolveTeacherTarget,
      resolveTeacherName,
    };
  }, [viewer, subjectsById, uidByEmail, studentScopedSubjects, teacherProfilesByUid]);

  return (
    <TeacherIdentityContext.Provider value={value}>
      {children}
    </TeacherIdentityContext.Provider>
  );
};

export function useOptionalTeacherIdentity(): TeacherIdentityContextValue | null {
  return useContext(TeacherIdentityContext);
}

export function useTeacherIdentity(): TeacherIdentityContextValue {
  const ctx = useContext(TeacherIdentityContext);
  if (!ctx) {
    throw new Error('useTeacherIdentity must be used within TeacherIdentityProvider');
  }
  return ctx;
}
