import React, { useEffect, useState, useRef, useCallback, lazy, Suspense } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import api, { getServerNow } from '../services/api';
import { connectSocket, disconnectSocket, getSocket } from '../services/socket';
import useProctoring from '../hooks/useProctoring';
import useDebounce from '../hooks/useDebounce';
import { asyncGetItem, asyncSetItem } from '../utils/asyncStorage';
import { Shield, ShieldAlert, Lock, CheckCircle2, Clock, AlertOctagon, AlertTriangle, AlertCircle, Play, Scale, Check, ChevronRight, X, Loader2 } from 'lucide-react';

const Editor = lazy(() => import('@monaco-editor/react'));

const LANGS = [
  { id: 'c',      name: 'C',    m: 'c'      },
  { id: 'cpp',    name: 'C++',  m: 'cpp'    },
  { id: 'java',   name: 'Java', m: 'java'   },
  { id: 'python', name: 'Python', m: 'python' },
];

const EXAM_TEMPLATES = {
  c: `#include <stdio.h>

int main() {
    // Read input and write your solution here
    char line[256];
    if (scanf("%s", line) != EOF) {
        printf("%s\\n", line);
    }
    return 0;
}`,
  cpp: `#include <iostream>
#include <string>
using namespace std;

int main() {
    // Read input and write your solution here
    string s;
    if (cin >> s) {
        cout << s << endl;
    }
    return 0;
}`,
  java: `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        // Read input and write your solution here
        if (sc.hasNextLine()) {
            System.out.println(sc.nextLine());
        }
    }
}`,
  python: `# Python 3
import sys

def solve():
    # Read input and write your solution here
    input_data = sys.stdin.read().split()
    if input_data:
        print(input_data[0])

if __name__ == "__main__":
    solve()`,
};

export const LiveExamPage = () => {
  const { id: examId } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();

  const [phase, setPhase] = useState('loading');
  const [exam, setExam] = useState(null);
  const [submission, setSubmission] = useState(null);
  const [answers, setAnswers] = useState([]);
  const [currentQ, setCurrentQ] = useState(0);
  const [timeLeft, setTimeLeft] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [isForceSaving, setIsForceSaving] = useState(false); // Emergency save lock state
  const [error, setError] = useState('');

  const [runResult, setRunResult] = useState(null);
  const [running, setRunning] = useState(false);
  const [judgeResult, setJudgeResult] = useState(null);
  const [judging, setJudging] = useState(false);
  const [codeStdin, setCodeStdin] = useState('');

  const timerRef = useRef(null);
  const submittedRef = useRef(false);
  const initFiredRef = useRef(false);

  // 🚀 REFS TO AVOID STALE CLOSURES
  const submissionRef = useRef(null);
  const answersRef = useRef([]);

  useEffect(() => { submissionRef.current = submission; }, [submission]);
  useEffect(() => { answersRef.current = answers; }, [answers]);

  const [toast, setToast] = useState(null);
  const [confirmModal, setConfirmModal] = useState(null);
  const [isConfirming, setIsConfirming] = useState(false);

  const [activeDraw, setActiveDraw] = useState(null);
  const [hoveredRight, setHoveredRight] = useState(null);
  const [mousePos, setMousePos] = useState({ x: 0, y: 0 });
  const [drawnLines, setDrawnLines] = useState([]);
  const matchingContainerRef = useRef(null);
  const leftDots = useRef({});
  const rightDots = useRef({});

  const showToast = (message, type = 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 4000);
  };

  const showConfirm = (message, onConfirm) => {
    setConfirmModal({ message, onConfirm });
  };

  const [proctorReady, setProctorReady] = useState(false);
  useEffect(() => {
    if (phase === 'exam') {
      setProctorReady(true);
    } else {
      setProctorReady(false);
    }
  }, [phase]);

  const handleRestricted = useCallback((msg) => { setPhase('restricted'); setError(msg); }, []);
  const handleAutoSubmit = useCallback((reason) => { doSubmit(true, reason); }, []);

  const proctoring = useProctoring({
    examId,
    enabled: ['exam', 'fullscreen'].includes(phase) && proctorReady && !submittedRef.current,
    maxViolations: 99,
    initialViolationCount: submission?.violationCount || 0,
    onRestricted: handleRestricted,
    onAutoSubmit: handleAutoSubmit,
  });

  const phaseRef = useRef(phase);
  const vCountRef = useRef(0);
  const proctoringRef = useRef(proctoring);

  useEffect(() => { phaseRef.current = phase; }, [phase]);
  useEffect(() => { vCountRef.current = proctoring.violationCount; }, [proctoring.violationCount]);
  useEffect(() => { proctoringRef.current = proctoring; }, [proctoring]);

  useEffect(() => {
    if (phase !== 'exam') return;
    // Lightweight heartbeat with jitter to spread traffic across 200-300 students
    const jitter = Math.floor(Math.random() * 5000);
    const heartbeat = setInterval(async () => {
      try {
        const res = await api.get(`/exams/${examId}/live-status`);
        const status = res.data?.data?.status || res.data?.status;
        const subStatus = res.data?.data?.submissionStatus;
        if (subStatus === 'force_submitted') {
          submittedRef.current = true;
          document.exitFullscreen?.().catch(() => { });
          setPhase('restricted');
          setError('Your session was terminated by the Proctor.');
          return;
        }
        if (subStatus === 'submitted' || subStatus === 'auto_submitted') {
          redirectToSubmittedScreen();
          return;
        }
        if (status === 'ended' || status === 'draft') {
          doSubmit(true, 'The exam has been closed.');
        }
      } catch (err) {
        if (err.response?.status === 404) {
          document.exitFullscreen?.().catch(() => { });
          alert("Exam terminated by proctor. You are being redirected to your dashboard.");
          window.location.href = '/student-dashboard';
        }
      }
    }, 30000 + jitter);
    return () => clearInterval(heartbeat);
  }, [phase, examId]);

  useEffect(() => {
    const preventBack = () => window.history.forward();
    window.history.pushState(null, null, window.location.href);
    window.addEventListener('popstate', preventBack);

    let lastUnloadViolationAt = 0;

    const handleBeforeUnload = (e) => {
      if ((phaseRef.current === 'exam' || phaseRef.current === 'fullscreen') && !submittedRef.current) {
        const now = Date.now();
        if (phaseRef.current === 'exam' && now - lastUnloadViolationAt > 1500) {
          lastUnloadViolationAt = now;
          const token = localStorage.getItem('token');
          const baseUrl = (api.defaults.baseURL || '/api').replace(/\/+$/, '');
          try {
            fetch(`${baseUrl}/violations`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {})
              },
              body: JSON.stringify({
                examId,
                type: 'page_reload',
                severity: 'critical',
                details: 'Student attempted page reload / hard refresh (exited fullscreen)'
              }),
              keepalive: true
            }).catch(() => {});
          } catch (_) {}
        }
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    const handleFullscreenChange = async () => {
      if (phaseRef.current === 'exam' && !document.fullscreenElement && !submittedRef.current) {
        if (Date.now() - lastUnloadViolationAt < 1500) return;
        vCountRef.current += 1;
        const newCount = vCountRef.current;
        proctoringRef.current.logViolation('fullscreen_exit', 'critical', `Student exited fullscreen mode (Total: ${newCount})`);
        try {
          await document.documentElement.requestFullscreen();
        } catch (err) {
          console.error("Failed to re-enter fullscreen.", err);
        }
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);

    return () => {
      window.removeEventListener('popstate', preventBack);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  useEffect(() => {
    if (phase !== 'exam' || submittedRef.current) return;
    const blockAction = (e) => {
      e.preventDefault();
      const type = e.type.toUpperCase();
      showToast(`${type} is strictly disabled during this exam.`, 'error');
    };

    const blockShortcuts = (e) => {
      const key = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.key === 'F5' || (ctrl && key === 'r')) {
        e.preventDefault();
        showToast('Page reload is disabled during this exam.', 'error');
        return;
      }
      if (ctrl && (['c', 'v', 'x', 'a'].includes(key))) {
        e.preventDefault();
        showToast('Shortcuts (Copy/Paste/Select-All) are disabled.', 'error');
      }
      if (ctrl && e.shiftKey && key === 'v') {
        e.preventDefault();
        showToast('Paste shortcut is disabled.', 'error');
      }
    };

    const blockContextMenu = (e) => e.preventDefault();

    window.addEventListener('copy', blockAction);
    window.addEventListener('paste', blockAction);
    window.addEventListener('cut', blockAction);
    window.addEventListener('contextmenu', blockContextMenu);
    window.addEventListener('keydown', blockShortcuts, true);
    window.addEventListener('dragover', blockAction);
    window.addEventListener('drop', blockAction);

    return () => {
      window.removeEventListener('copy', blockAction);
      window.removeEventListener('paste', blockAction);
      window.removeEventListener('cut', blockAction);
      window.removeEventListener('contextmenu', blockContextMenu);
      window.removeEventListener('keydown', blockShortcuts, true);
      window.removeEventListener('dragover', blockAction);
      window.removeEventListener('drop', blockAction);
    };
  }, [phase]);

  useEffect(() => {
    if (initFiredRef.current) return;
    initFiredRef.current = true;

    (async () => {
      try {
        const examRes = await api.get(`/exams/${examId}`);
        let e = examRes.data.data;

        const subRes = await api.post(`/submissions/start/${examId}`);
        const s = subRes.data.data;

        if (s.answers && s.answers.length > 0) {
          const dealtQuestions = s.answers.map(ans => {
            const originalQ = e.questions.find(q => (q._id || q.id) === ans.questionId);
            if (!originalQ) return null;
            return {
              ...originalQ,
              options: ans.options || originalQ.options,
              matchingLeft: ans.matchingLeft,
              matchingRight: ans.matchingRight
            };
          }).filter(Boolean);

          e.questions = dealtQuestions;

          setAnswers(s.answers.map(ans => {
            const isCoding = ans.questionType === 'coding' || ans.questionType === 'Programming';
            const lang = ans.language || 'python';
            const codeVal = isCoding && (!ans.code || ans.code.trim() === '') ? (EXAM_TEMPLATES[lang] || '') : (ans.code || '');
            return {
              ...ans,
              code: codeVal,
              studentMatches: ans.studentMatches || {}
            };
          }));
        } else {
          setAnswers(e.questions.map(q => {
            const isCoding = q.type === 'coding' || q.type === 'Programming';
            return {
              questionId: q._id || q.id, questionType: q.type,
              selectedOption: -1, selectedOptionId: null,
              code: isCoding ? (EXAM_TEMPLATES['python'] || '') : '',
              language: 'python',
              textAnswer: '',
              studentMatches: {},
              score: 0, maxScore: q.points,
            };
          }));
        }

        let initialTimeLeft = e.durationMinutes * 60;
        if (typeof s.remainingSeconds === 'number') {
          initialTimeLeft = Math.max(0, s.remainingSeconds);
        } else if (s.expiresAt) {
          const endMs = new Date(s.expiresAt).getTime();
          const nowMs = getServerNow();
          initialTimeLeft = Math.max(0, Math.floor((endMs - nowMs) / 1000));
        } else {
          const effectiveEndTime = s.rescheduledEndTime || e.endTime;
          if (effectiveEndTime) {
            const endMs = new Date(effectiveEndTime).getTime();
            const nowMs = getServerNow();
            initialTimeLeft = Math.max(0, Math.floor((endMs - nowMs) / 1000));
          } else if (s.startTime) {
            const endMs = new Date(s.startTime).getTime() + (e.durationMinutes * 60 * 1000);
            const nowMs = getServerNow();
            initialTimeLeft = Math.max(0, Math.floor((endMs - nowMs) / 1000));
          }
        }

        setTimeLeft(initialTimeLeft);
        setExam(e);
        setSubmission(s);

        const socket = connectSocket();
        const joinPayload = { examId, studentId: user?._id || user?.id, studentName: user?.name };
        socket.emit('join_exam', joinPayload);
        socket.on('connect', () => {
          socket.emit('join_exam', joinPayload);
        });

        socket.on('force_submit', (data) => {
          performForceSubmit(data.reason);
        });

        socket.on('exam_deleted', (data) => {
          if (String(data.examId) === String(examId)) {
            document.exitFullscreen?.().catch(() => { });
            alert('This exam has been deleted by the instructor.');
            window.location.href = '/student-dashboard';
          }
        });

        socket.on('exam_status_changed', (data) => {
          if (String(data.examId) === String(examId) && (data.status === 'ended' || data.status === 'draft')) {
            const resEnd = submissionRef.current?.rescheduledEndTime;
            if (data.status === 'ended' && resEnd && getServerNow() < new Date(resEnd).getTime()) {
              return;
            }
            showToast(`The proctor has ended this exam.`, 'error');
            doSubmit(true, 'Exam ended by instructor');
          }
        });

        setPhase(e.proctoring?.requireFullscreen ? 'fullscreen' : 'exam');
      } catch (err) {
        let msg = err.response?.data?.message || err.message || 'Failed to load exam';
        setError(msg);
        setPhase('error');
      }
    })();
    return () => {
      const socket = getSocket();
      if (socket) {
        socket.off('connect');
        socket.off('force_submit');
        socket.off('exam_deleted');
        socket.off('exam_status_changed');
      }
      disconnectSocket();
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [examId, user]);

  useEffect(() => {
    if (phase !== 'exam') return;
    timerRef.current = setInterval(() => {
      setTimeLeft(prev => {
        if (prev <= 1) { 
          // Jitter auto-submit across 0-3.5s to prevent 300 simultaneous submissions hitting the DB at second 0
          const submitJitter = Math.floor(Math.random() * 3500);
          setTimeout(() => {
            doSubmit(true, 'Exam window has closed.');
          }, submitJitter);
          return 0; 
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timerRef.current);
  }, [phase]);

  const debouncedAnswers = useDebounce(answers, 2000);

  const isAlreadySubmittedError = (err) => {
    const data = err?.response?.data;
    const msg = (data?.message || '').toLowerCase();
    return Boolean(data?.alreadySubmitted || msg.includes('already submitted') || msg.includes('cannot modify a submitted exam'));
  };

  const redirectToSubmittedScreen = useCallback(() => {
    submittedRef.current = true;
    setSubmitting(false);
    document.exitFullscreen?.().catch(() => { });
    setPhase('submitted');
  }, []);

  useEffect(() => {
    if (phase !== 'exam' || !submission) return;
    const submissionId = submission._id || submission.id;
    if (debouncedAnswers && debouncedAnswers.length > 0) {
      api.put(`/submissions/${submissionId}/save`, { answers: debouncedAnswers }).catch((err) => {
        if (isAlreadySubmittedError(err)) {
          redirectToSubmittedScreen();
          return;
        }
        showToast('Auto-save failed: ' + (err.response?.data?.message || err.message), 'error');
      });
    }
  }, [phase, debouncedAnswers, submission, redirectToSubmittedScreen]);

  // 🚀 NEW: Imperative Flush / Emergency Save logic
  const forceSaveAllAnswers = async () => {
    const sub = submissionRef.current || submission;
    if (!sub) return false;

    setIsForceSaving(true);
    try {
      const submissionId = sub._id || sub.id;
      await api.put(`/submissions/${submissionId}/save`, { answers: answersRef.current });
      return true;
    } catch (error) {
      if (isAlreadySubmittedError(error)) {
        redirectToSubmittedScreen();
        return 'already_submitted';
      }
      console.error("Emergency save failed", error);
      return false;
    } finally {
      setIsForceSaving(false);
    }
  };

  const handlePrev = useCallback(() => {
    setCurrentQ(p => Math.max(0, p - 1));
    setRunResult(null);
    setJudgeResult(null);
    forceSaveAllAnswers().catch(() => { });
  }, []);

  const handleNext = useCallback(() => {
    setCurrentQ(p => Math.min((exam?.questions?.length || 1) - 1, p + 1));
    setRunResult(null);
    setJudgeResult(null);
    forceSaveAllAnswers().catch(() => { });
  }, [exam?.questions?.length]);

  const performForceSubmit = async (reason) => {
    submittedRef.current = true;
    setSubmitting(true);

    const sub = submissionRef.current;
    if (!sub) {
      document.exitFullscreen?.().catch(() => { });
      window.location.href = '/student-dashboard';
      return;
    }

    const submissionId = sub._id || sub.id;

    try {
      await api.put(`/submissions/${submissionId}/submit`, {
        answers: answersRef.current,
        autoSubmit: true,
        reason
      });
      document.exitFullscreen?.().catch(() => { });
      setPhase('restricted');
      setError(`Your session was violently terminated by the Proctor. Reason: ${reason}`);
    } catch (err) {
      document.exitFullscreen?.().catch(() => { });
      window.location.href = '/student-dashboard';
    }
  };

  const updateLines = useCallback(() => {
    if (!matchingContainerRef.current) return;
    const rect = matchingContainerRef.current.getBoundingClientRect();
    const newLines = [];
    const q = exam?.questions?.[currentQ];

    if (!q || q.type !== 'matching') {
      setDrawnLines([]);
      return;
    }

    const ans = answers.find(a => a.questionId === (q._id || q.id)) || {};
    const matches = ans.studentMatches || {};

    Object.entries(matches).forEach(([lId, rId]) => {
      const lDot = leftDots.current[lId];
      const rDot = rightDots.current[rId];
      if (lDot && rDot) {
        const lRect = lDot.getBoundingClientRect();
        const rRect = rDot.getBoundingClientRect();
        newLines.push({
          key: lId + rId,
          x1: lRect.left + lRect.width / 2 - rect.left,
          y1: lRect.top + lRect.height / 2 - rect.top,
          x2: rRect.left + rRect.width / 2 - rect.left,
          y2: rRect.top + rRect.height / 2 - rect.top
        });
      }
    });
    setDrawnLines(newLines);
  }, [answers, currentQ, exam]);

  useEffect(() => {
    updateLines();
    window.addEventListener('resize', updateLines);
    window.addEventListener('scroll', updateLines, true);
    const timeout = setTimeout(updateLines, 50);
    return () => {
      window.removeEventListener('resize', updateLines);
      window.removeEventListener('scroll', updateLines, true);
      clearTimeout(timeout);
    };
  }, [updateLines, phase, answers]);

  const enterFullscreen = () => {
    const handleSuccess = async () => {
      const subId = submissionRef.current?._id || submissionRef.current?.id;
      if (subId) {
        const started = await asyncGetItem(`exam_started_${subId}`);
        if (!started) {
          await asyncSetItem(`exam_started_${subId}`, Date.now().toString());
        }
      }
      setPhase('exam');
    };

    document.documentElement.requestFullscreen?.()
      .then(handleSuccess)
      .catch(handleSuccess);
  };

  const updateAnswer = (qId, field, value) => {
    setAnswers(prev => prev.map(a => a.questionId === qId ? { ...a, [field]: value } : a));
  };

  const doSubmit = async (auto = false, reason = '') => {
    if (submittedRef.current) return;
    if (auto) submittedRef.current = true;

    const saveStatus = await forceSaveAllAnswers(); // 🚀 NEW: Ensures the final keystrokes are flushed before asking for confirmation
    if (saveStatus === 'already_submitted') return;

    if (!auto) {
      showConfirm('Are you sure you want to submit this exam? This action cannot be undone.', () => {
        performSubmit(auto, reason);
      });
    } else {
      performSubmit(auto, reason);
    }
  };

  const performSubmit = async (auto = false, reason = '') => {
    submittedRef.current = true;
    setSubmitting(true);
    const submissionId = submissionRef.current?._id || submissionRef.current?.id || submission?._id || submission?.id;
    try {
      await api.put(`/submissions/${submissionId}/submit`, { answers: answersRef.current || answers, autoSubmit: auto, reason });
      redirectToSubmittedScreen();
    } catch (err) {
      if (isAlreadySubmittedError(err)) {
        redirectToSubmittedScreen();
        return;
      }
      showToast('Submit failed: ' + (err.response?.data?.message || err.message), 'error');
      submittedRef.current = false;
      setSubmitting(false);
    }
  };

  // Ensure coding question has boilerplate when active question changes
  useEffect(() => {
    const q = exam?.questions?.[currentQ];
    if (q && (q.type === 'coding' || q.type === 'Programming')) {
      const qIdSafe = q._id || q.id;
      const curAns = answersRef.current.find(a => a.questionId === qIdSafe);
      if (curAns && (!curAns.code || curAns.code.trim() === '')) {
        const lang = curAns.language || 'python';
        updateAnswer(qIdSafe, 'code', EXAM_TEMPLATES[lang] || '');
      }
    }
  }, [currentQ, exam?.questions]);

  // 🚀 Task 3: Compile & run sample test cases (0 marks awarded)
  const handleRunCode = async () => {
    const ans = answers[currentQ];
    const q = exam?.questions?.find(qq => (qq._id || qq.id) === ans?.questionId) || exam?.questions?.[currentQ];
    if (!ans?.code) return;

    setRunning(true);
    setRunResult(null);
    setJudgeResult(null);

    try {
      const sampleCases = (q?.testCases || []).filter(tc => !tc.isHidden || tc.isHidden === false || tc.isHidden === 0 || tc.isHidden === 'false');
      const payload = { language: ans.language || 'python', code: ans.code, stdin: codeStdin };
      if (sampleCases.length > 0) {
        payload.sampleTestCases = sampleCases.map(tc => ({
          input: tc.input || '',
          expectedOutput: tc.expectedOutput || ''
        }));
      }
      const r = await api.post('/compiler/execute', payload);
      const resData = r.data;

      if (resData.sampleResults) {
        setRunResult({
          isSampleRun: true,
          allPassed: resData.allPassed,
          sampleResults: resData.sampleResults,
          error: resData.error,
          message: resData.message,
          success: resData.success
        });
      } else if (resData.success) {
        setRunResult({ output: resData.output, error: null, executionTime: resData.executionTime, success: true });
      } else {
        setRunResult({ error: resData.stderr, output: '', errorType: resData.errorType, success: false });
      }
    } catch (e) {
      setRunResult({ error: e.response?.data?.message || e.message || 'Execution failed', output: '', success: false });
    } finally {
      setRunning(false);
    }
  };

  // 🚀 Task 3: Submit code for evaluation against all test cases; marks strictly derived from hidden test cases
  const handleJudge = async () => {
    const ans = answers[currentQ];
    const q = exam?.questions?.find(qq => (qq._id || qq.id) === ans?.questionId) || exam?.questions?.[currentQ];
    if (!ans?.code) return;

    setJudging(true);
    setJudgeResult(null);
    setRunResult(null);

    try {
      const r = await api.post('/compiler/judge', {
        language: ans.language || 'python',
        code: ans.code,
        questionId: ans.questionId,
        testCases: q?.testCases,
        timeLimitSec: q?.timeLimitSeconds || 5,
      });

      const d = r.data.data;
      setJudgeResult(d);

      // Task 3: Marks are awarded strictly based on hidden test cases
      const totalScoring = d.totalScoring || d.total || 0;
      const passedScoring = d.passedScoring ?? d.passed ?? 0;
      const qPoints = Number(q?.points) || 10;
      const score = totalScoring > 0 ? Math.round((passedScoring / totalScoring) * qPoints) : 0;

      updateAnswer(ans.questionId, 'score', score);
      updateAnswer(ans.questionId, 'verdict', d.verdict);
      updateAnswer(ans.questionId, 'passedTests', passedScoring);
      updateAnswer(ans.questionId, 'totalTests', totalScoring);
    } catch (e) {
      console.error("Judge failed:", e);
      setJudgeResult({
        verdict: 'error',
        passed: 0,
        total: 0,
        results: [],
        message: e.response?.data?.message || e.message || 'Judge failed'
      });
    } finally {
      setJudging(false);
    }
  };

  const fmtTime = (s) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  const isLow = timeLeft < 300;

  const restrictionMinutes = exam?.proctoring?.restrictionMinutes || exam?.proctoringRules?.restrictionMinutes || 0;
  const examDurationMinutes = exam?.durationMinutes || 60;
  
  // Cap restriction so it cannot exceed exam duration, and never lock if restrictionMinutes is 0 or invalid
  const effectiveRestrictionSec = (restrictionMinutes > 0 && restrictionMinutes < examDurationMinutes)
    ? restrictionMinutes * 60
    : 0;

  // Resolve start time using calibrated server clock
  const serverNowMs = getServerNow();
  const subStartTimeMs = submission?.createdAt 
    ? Math.min(new Date(submission.createdAt).getTime(), serverNowMs) 
    : serverNowMs;
  const actualElapsedSeconds = Math.max(0, Math.floor((serverNowMs - subStartTimeMs) / 1000));
  const remainingLockSec = Math.max(0, effectiveRestrictionSec - actualElapsedSeconds);
  const isSubmissionAllowed = remainingLockSec === 0;
  const lockedMinutesLeft = Math.ceil(remainingLockSec / 60);

  const q = exam?.questions?.[currentQ];
  const qIdSafe = q ? (q._id || q.id) : null;
  const ans = q ? (answers.find(a => a.questionId === qIdSafe) || {}) : {};

  const vCount = proctoring.violationCount;
  const lastPenalizedRef = useRef(0);

  useEffect(() => {
    const maxV = exam?.proctoring?.maxViolations || exam?.proctoringRules?.maxViolations || 3;
    const penaltyThreshold = Math.floor(maxV / 2);

    if (vCount > penaltyThreshold && lastPenalizedRef.current === 0 && phase === 'exam') {
      lastPenalizedRef.current = vCount;
      setTimeLeft(prev => Math.max(0, Math.floor(prev * 0.75)));
    }
  }, [vCount, phase, exam]);

  useEffect(() => {
    const maxV = exam?.proctoring?.maxViolations || exam?.proctoringRules?.maxViolations || 3;

    if (vCount >= maxV && !submittedRef.current && phase === 'exam') {
      doSubmit(true, `Exceeded maximum fullscreen exit violations (${maxV})`);
    }
  }, [vCount, phase, exam]);

  return (
    <React.Fragment>
      {phase === 'loading' && (
        <div className="h-screen flex items-center justify-center bg-gray-950 text-white">
          <div className="text-center"><Shield className="w-16 h-16 text-emerald-500 mx-auto mb-4 animate-pulse" /><p className="text-gray-400">Loading secure exam environment…</p></div>
        </div>
      )}

      {(phase === 'error' || phase === 'restricted') && (
        <div className="h-screen flex items-center justify-center bg-gray-950 text-white">
          <div className="text-center max-w-md">
            {phase === 'restricted' ? <ShieldAlert className="w-14 h-14 text-amber-500 mx-auto mb-4" /> : <AlertCircle className="w-14 h-14 text-red-500 mx-auto mb-4" />}
            <h2 className="text-2xl font-bold mb-2">{phase === 'restricted' ? 'Access Restricted' : 'Error'}</h2>
            <p className="text-gray-400 mb-6">{error}</p>
            <button onClick={() => navigate('/student-dashboard')} className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 px-8 rounded-xl">Back to Dashboard</button>
          </div>
        </div>
      )}

      {phase === 'fullscreen' && (
        <div className="h-screen flex items-center justify-center bg-gray-950 text-white">
          <div className="text-center max-w-md">
            <Lock className="w-14 h-14 text-amber-500 mx-auto mb-6" />
            <h2 className="text-2xl font-bold mb-2">Fullscreen Required</h2>
            <p className="text-gray-400 mb-8">This exam requires fullscreen mode for security.</p>
            <button onClick={enterFullscreen} className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-4 px-10 rounded-xl text-lg">Enter Fullscreen & Start</button>
          </div>
        </div>
      )}

      {phase === 'submitted' && (
        <div className="h-screen flex items-center justify-center bg-gray-950 text-white">
          <div className="text-center">
            <CheckCircle2 className="w-14 h-14 text-emerald-500 mx-auto mb-4" />
            <h2 className="text-2xl font-bold mb-2 text-emerald-400">Exam Submitted!</h2>
            <p className="text-gray-400 mb-6">Your answers have been securely recorded.</p>
            <button onClick={() => navigate('/student-dashboard')} className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 px-8 rounded-xl">Back to Dashboard</button>
          </div>
        </div>
      )}

      {phase === 'exam' && (!exam || !answers.length || !q) && (
        <div className="h-screen flex items-center justify-center bg-gray-950 text-white">
          <div className="text-center"><Loader2 className="w-10 h-10 text-emerald-500 mx-auto mb-4 animate-spin" /><p className="text-gray-400">Preparing questions…</p></div>
        </div>
      )}

      {phase === 'exam' && exam && answers.length > 0 && q && (
        <div className="h-screen flex flex-col bg-gray-950 text-white overflow-hidden select-none transition-all duration-700" style={{ fontFamily: "'Inter', sans-serif" }}>

          {!document.fullscreenElement && !submittedRef.current && (
            <div className="fixed inset-0 z-[500] bg-gray-950 flex items-center justify-center p-6 text-center animate-in fade-in duration-300">
              <div className="max-w-md">
                <AlertOctagon className="w-16 h-16 text-red-500 mx-auto mb-6" />
                <h2 className="text-3xl font-black text-white mb-4 uppercase tracking-tighter">EXAM LOCKED</h2>
                <p className="text-gray-400 mb-10 font-medium leading-relaxed">
                  Fullscreen exit detected. Please return to fullscreen immediately to resume your session.
                </p>
                <button
                  onClick={() => document.documentElement.requestFullscreen().catch(() => { })}
                  className="w-full bg-emerald-600 hover:bg-emerald-500 text-white font-black py-5 rounded-2xl shadow-2xl shadow-emerald-900/40 transition-all transform active:scale-95 text-lg"
                >
                  RETURN TO FULLSCREEN
                </button>
                <p className="mt-6 text-[10px] font-black text-red-500 uppercase tracking-[0.3em] animate-pulse">Violation Logged • Proctor Notified</p>
              </div>
            </div>
          )}

          <div className="flex flex-col md:flex-row items-center justify-between gap-4 px-6 py-3 bg-gray-900 border-b border-gray-800 flex-shrink-0">
            <div className="flex items-center gap-4">
              <span className="text-lg font-bold flex items-center gap-2">
                <Shield className="w-5 h-5 text-emerald-400" />
                {exam?.title || 'Exam Environment'}
              </span>

              {proctoring?.violationCount > 0 ? (
                <span className="text-xs font-black px-3 py-1 rounded-lg bg-red-500/20 text-red-400 animate-pulse border border-red-500/40">
                  Warning: {proctoring.violationCount}/{exam?.proctoring?.maxViolations || exam?.proctoringRules?.maxViolations || 3} Violations Registered
                </span>
              ) : (
                <span className="text-xs font-bold px-3 py-1 rounded-lg bg-emerald-500/20 text-emerald-400 border border-emerald-500/20">
                  System Environment Stable
                </span>
              )}
            </div>

            <div className={`font-mono text-xl font-bold px-6 py-2 rounded-lg border ${isLow ? 'bg-red-500/20 border-red-500 text-red-400 animate-pulse' : 'bg-gray-800 border-gray-700 text-white'}`}>
              {fmtTime(timeLeft)}
            </div>

            <button
              onClick={() => doSubmit(false)}
              disabled={submitting || !isSubmissionAllowed}
              className={`${isSubmissionAllowed ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-gray-700 opacity-50 cursor-not-allowed'} text-white font-bold py-2 px-6 rounded-lg text-sm transition-all shadow-lg`}
            >
              {submitting ? 'Submitting…' : !isSubmissionAllowed ? `Locked (${lockedMinutesLeft}m left)` : 'Submit Exam'}
            </button>
          </div>

          <div className="flex flex-col md:flex-row flex-1 overflow-hidden">
            <div className="w-full md:w-56 flex-shrink-0 bg-gray-900/50 border-b md:border-r border-gray-800 flex flex-col p-4 md:overflow-y-auto">
              <h3 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-3">Questions ({exam?.questions?.length || 0})</h3>
              <div className="flex md:grid md:grid-cols-4 gap-1.5 overflow-x-auto md:overflow-visible pb-2 md:pb-0">
                {exam?.questions?.map((qq, idx) => {
                  const qqIdSafe = qq._id || qq.id;
                  const a = answers.find(x => x.questionId === qqIdSafe);

                  let done = false;
                  let passed = false;
                  let failed = false;
                  if (a) {
                    if (qq.type === 'coding') {
                      // For coding questions: only turn green if verdict is accepted!
                      // Do NOT mark as done/green merely because boilerplate code is in a.code
                      if (a.verdict) {
                        if (a.verdict === 'accepted') passed = true;
                        else failed = true;
                      }
                    } else if (qq.type === 'mcq') {
                      done = (a.selectedOptionId !== null || a.selectedOption >= 0);
                    } else if (qq.type === 'subjective') {
                      done = (a.textAnswer && a.textAnswer.trim().length > 0);
                    } else if (qq.type === 'matching') {
                      done = (a.studentMatches && Object.keys(a.studentMatches).length > 0);
                    }
                  }

                  let bgClass = 'bg-[#1e2330] text-gray-300 hover:bg-[#2a3040]';
                  if (passed) bgClass = 'bg-emerald-600 text-white hover:bg-emerald-500';
                  else if (failed) bgClass = 'bg-red-600 text-white hover:bg-red-500';
                  else if (done) bgClass = 'bg-emerald-600 text-white hover:bg-emerald-500';

                  const activeClass = (currentQ === idx) ? 'ring-2 ring-blue-500 ring-offset-2 ring-offset-slate-900 border-transparent' : 'border-transparent';

                  return (
                    <button key={qqIdSafe} onClick={() => { setCurrentQ(idx); setRunResult(null); setJudgeResult(null); }}
                      className={`min-w-[2.25rem] h-9 rounded-lg text-xs font-bold transition-all ${bgClass} ${activeClass}`}>
                      {idx + 1}
                    </button>
                  );
                })}
              </div>

              {proctoring.violations.length > 0 && (
                <div className="mt-4">
                  <h3 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2 flex items-center gap-1.5"><AlertTriangle size={14} className="text-amber-500" /> Violations Log</h3>
                  <div className="space-y-1 max-h-40 overflow-y-auto">
                    {proctoring.violations.slice(-6).map((v, i) => (
                      <div key={i} className="text-[10px] text-gray-500 flex items-center gap-1.5">
                        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${v.severity === 'critical' ? 'bg-red-500' : v.severity === 'high' ? 'bg-orange-500' : 'bg-amber-500'}`} />
                        <span className="truncate">{v.type?.replace(/_/g, ' ')}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex-1 flex flex-col overflow-hidden">
              {q.type === 'mcq' ? (
                <div className="flex-1 overflow-auto p-8">
                  <div className="max-w-3xl mx-auto">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="bg-blue-500/20 text-blue-400 text-xs font-bold px-3 py-1 rounded-lg">Q{currentQ + 1}</span>
                      <span className="bg-gray-800 text-gray-400 text-xs font-bold px-3 py-1 rounded-lg">{q.points} pts</span>
                      <span className="bg-purple-500/20 text-purple-400 text-xs font-bold px-3 py-1 rounded-lg">MCQ</span>
                    </div>
                    <h2 className="text-xl font-bold mb-2">{q.title}</h2>
                    {q.description && <p className="text-gray-400 mb-6 whitespace-pre-wrap">{q.description}</p>}
                    <div className="space-y-3">
                      {q.options?.map((opt, oi) => {
                        const optId = opt.id || opt._id;
                        const isSelected = optId ? ans.selectedOptionId === optId : ans.selectedOption === oi;

                        return (
                          <label key={optId || oi} className={`flex items-center gap-4 p-4 rounded-xl border cursor-pointer transition-all ${isSelected ? 'border-blue-500 bg-blue-500/10' : 'border-gray-700 bg-gray-800/50 hover:border-gray-600'
                            }`}>
                            <input type="radio" name={`q-${qIdSafe}`} className="w-5 h-5 accent-blue-500"
                              checked={isSelected}
                              onChange={() => {
                                setAnswers(prev => prev.map(a =>
                                  a.questionId === qIdSafe
                                    ? { ...a, selectedOptionId: optId, selectedOption: oi }
                                    : a
                                ));
                              }} />
                            <span className="text-gray-200">{opt.text}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>

              ) : q.type === 'matching' ? (
                <div className="flex-1 overflow-auto p-8">
                  <div className="max-w-4xl mx-auto">
                    <div className="flex items-center gap-3 mb-2">
                      <span className="bg-blue-500/20 text-blue-400 text-xs font-bold px-3 py-1 rounded-lg">Q{currentQ + 1}</span>
                      <span className="bg-gray-800 text-gray-400 text-xs font-bold px-3 py-1 rounded-lg">{q.points} pts</span>
                      <span className="bg-pink-500/20 text-pink-400 text-xs font-bold px-3 py-1 rounded-lg">MATCHING (LASER BEAM)</span>
                    </div>
                    <h2 className="text-xl font-bold mb-2">{q.title}</h2>
                    {q.description && <p className="text-gray-400 mb-6 whitespace-pre-wrap">{q.description}</p>}

                    <div
                      ref={matchingContainerRef}
                      className="relative mt-10 p-6 bg-gray-900/30 rounded-[2rem] border border-gray-800 select-none overflow-hidden touch-none"
                      onPointerMove={(e) => {
                        if (activeDraw && matchingContainerRef.current) {
                          const rect = matchingContainerRef.current.getBoundingClientRect();
                          setMousePos({ x: e.clientX - rect.left, y: e.clientY - rect.top });
                        }
                      }}
                      onPointerUp={(e) => {
                        if (activeDraw && hoveredRight) {
                          const newMatches = { ...(ans.studentMatches || {}) };
                          Object.keys(newMatches).forEach(k => {
                            if (newMatches[k] === hoveredRight) delete newMatches[k];
                          });
                          newMatches[activeDraw] = hoveredRight;
                          updateAnswer(qIdSafe, 'studentMatches', newMatches);
                        }
                        setActiveDraw(null);
                      }}
                      onPointerLeave={() => setActiveDraw(null)}
                    >
                      <svg className="absolute inset-0 w-full h-full pointer-events-none z-10">
                        {drawnLines.map(line => (
                          <line key={line.key} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} stroke="#10b981" strokeWidth="4" strokeLinecap="round" className="drop-shadow-[0_0_8px_rgba(16,185,129,0.8)]" />
                        ))}

                        {activeDraw && leftDots.current[activeDraw] && matchingContainerRef.current && (() => {
                          const lRect = leftDots.current[activeDraw].getBoundingClientRect();
                          const cRect = matchingContainerRef.current.getBoundingClientRect();
                          const x1 = lRect.left + lRect.width / 2 - cRect.left;
                          const y1 = lRect.top + lRect.height / 2 - cRect.top;
                          return (
                            <line
                              x1={x1} y1={y1}
                              x2={mousePos.x} y2={mousePos.y}
                              stroke="#3b82f6" strokeWidth="4" strokeDasharray="8,8" strokeLinecap="round" className="animate-pulse drop-shadow-[0_0_8px_rgba(59,130,246,0.8)]"
                            />
                          );
                        })()}
                      </svg>

                      <div className="flex justify-between items-stretch gap-20 relative z-20">
                        <div className="flex-1 flex flex-col justify-around space-y-6">
                          {q.matchingLeft?.map(item => (
                            <div
                              key={item.id}
                              className={`relative bg-gray-800/80 p-5 rounded-2xl border flex justify-between items-center shadow-lg cursor-pointer transition-all ${activeDraw === item.id ? 'border-blue-500 scale-[1.02]' : 'border-gray-700'}`}
                              onPointerDown={(e) => {
                                e.preventDefault();
                                const newMatches = { ...(ans.studentMatches || {}) };
                                delete newMatches[item.id];
                                updateAnswer(qIdSafe, 'studentMatches', newMatches);

                                setActiveDraw(item.id);
                                const rect = matchingContainerRef.current.getBoundingClientRect();
                                setMousePos({ x: e.clientX - rect.left, y: e.clientY - rect.top });
                              }}
                            >
                              <span className="font-bold text-gray-200 text-sm pointer-events-none">{item.text}</span>
                              <div
                                ref={el => leftDots.current[item.id] = el}
                                className={`w-6 h-6 rounded-full border-4 transition-all z-30 flex-shrink-0 -mr-8 shadow-xl ${ans.studentMatches?.[item.id] ? 'bg-emerald-500 border-emerald-400' : 'bg-gray-900 border-gray-500'}`}
                              ></div>
                            </div>
                          ))}
                        </div>

                        <div className="flex-1 flex flex-col justify-around space-y-6">
                          {q.matchingRight?.map(item => (
                            <div
                              key={item.id}
                              className={`relative bg-gray-800/80 p-5 rounded-2xl border flex justify-between items-center flex-row-reverse shadow-lg cursor-pointer transition-all ${hoveredRight === item.id && activeDraw ? 'border-emerald-500 scale-[1.02] bg-gray-800' : 'border-gray-700'}`}
                              onPointerEnter={() => setHoveredRight(item.id)}
                              onPointerLeave={() => setHoveredRight(null)}
                              onClick={() => {
                                if (!activeDraw) {
                                  const newMatches = { ...(ans.studentMatches || {}) };
                                  let found = false;
                                  Object.keys(newMatches).forEach(k => {
                                    if (newMatches[k] === item.id) { delete newMatches[k]; found = true; }
                                  });
                                  if (found) updateAnswer(qIdSafe, 'studentMatches', newMatches);
                                }
                              }}
                            >
                              <span className="font-bold text-gray-200 text-sm text-right pointer-events-none">{item.text}</span>
                              <div
                                ref={el => rightDots.current[item.id] = el}
                                className={`w-6 h-6 rounded-full border-4 transition-all z-30 flex-shrink-0 -ml-8 shadow-xl ${Object.values(ans.studentMatches || {}).includes(item.id) ? 'bg-emerald-500 border-emerald-400' : 'bg-gray-900 border-gray-500'}`}
                              ></div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>

                  </div>
                </div>

              ) : q.type === 'coding' ? (
                <div className="flex-1 flex overflow-hidden">
                  <div className="w-2/5 min-w-0 border-r border-gray-800 overflow-y-auto p-6 bg-gray-900/30">
                    <div className="flex items-center gap-3 mb-3">
                      <span className="bg-blue-500/20 text-blue-400 text-xs font-bold px-3 py-1 rounded-lg">Q{currentQ + 1}</span>
                      <span className="bg-emerald-500/20 text-emerald-400 text-xs font-bold px-3 py-1 rounded-lg">{q.points} pts</span>
                      <span className="bg-orange-500/20 text-orange-400 text-xs font-bold px-3 py-1 rounded-lg">Coding</span>
                    </div>
                    <h2 className="text-xl font-bold mb-3 break-words">{q.title}</h2>
                    <p className="text-gray-400 whitespace-pre-wrap break-words mb-6 leading-relaxed">{q.description}</p>
                    {q.constraints && (
                      <div className="mb-4"><h4 className="text-sm font-bold text-white mb-2">Constraints</h4>
                        <pre className="bg-gray-800 border border-gray-700 p-3 rounded-lg text-blue-300 font-mono text-sm whitespace-pre-wrap break-words overflow-x-auto">{q.constraints}</pre>
                      </div>
                    )}
                    {q.testCases?.filter(tc => !tc.isHidden).length > 0 && (
                      <div><h4 className="text-sm font-bold text-white mb-3">Examples</h4>
                        {q.testCases.filter(tc => !tc.isHidden).map((tc, i) => (
                          <div key={i} className="bg-gray-800 border border-gray-700 rounded-lg overflow-hidden mb-3">
                            <div className="bg-gray-900 px-3 py-1.5 text-xs font-bold text-gray-400 border-b border-gray-700">Example {i + 1}</div>
                            <div className="p-3 grid grid-cols-2 gap-4 text-sm">
                              <div className="min-w-0"><div className="text-[10px] text-gray-500 uppercase mb-1">Input</div><pre className="font-mono text-gray-300 whitespace-pre-wrap break-words overflow-x-auto">{tc.input}</pre></div>
                              <div className="min-w-0"><div className="text-[10px] text-gray-500 uppercase mb-1">Output</div><pre className="font-mono text-gray-300 whitespace-pre-wrap break-words overflow-x-auto">{tc.expectedOutput}</pre></div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex-1 min-w-0 flex flex-col overflow-hidden bg-[#1e1e1e]">
                    <div className="flex items-center gap-2 px-4 py-2 bg-gray-900 border-b border-gray-800 flex-shrink-0">
                      <select 
                        value={ans.language || 'python'} 
                        onChange={e => {
                          const newLang = e.target.value;
                          setAnswers(prev => prev.map(a => {
                            if (a.questionId !== qIdSafe) return a;
                            const oldLang = a.language || 'python';
                            const currentCode = a.code || '';
                            const codeByLang = { ...(a.codeByLang || {}), [oldLang]: currentCode };
                            const normalized = currentCode.replace(/\r\n/g, '\n').trim();
                            const isBoilerplate = !normalized || Object.values(EXAM_TEMPLATES).some(t => t.replace(/\r\n/g, '\n').trim() === normalized);
                            const savedForNewLang = codeByLang[newLang];
                            const nextCode = (savedForNewLang !== undefined && savedForNewLang.trim() !== '')
                              ? savedForNewLang
                              : (isBoilerplate || !savedForNewLang ? (EXAM_TEMPLATES[newLang] || '') : currentCode);
                            return { ...a, language: newLang, code: nextCode, codeByLang };
                          }));
                        }}
                        className="bg-gray-800 text-white text-sm border border-gray-700 rounded-lg px-3 py-1.5 outline-none cursor-pointer font-semibold">
                        {LANGS.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                      </select>
                      <div className="ml-auto flex gap-2">
                        <button onClick={handleRunCode} disabled={running || judging}
                          className="bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white text-xs font-bold px-4 py-1.5 rounded-lg shadow-sm transition-colors">
                          {running ? 'Compiling…' : 'Compile'}
                        </button>
                        <button onClick={handleJudge} disabled={running || judging}
                          className="bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white text-xs font-bold px-4 py-1.5 rounded-lg shadow-sm transition-colors">
                          {judging ? 'Evaluating…' : 'Submit Code'}
                        </button>
                      </div>
                    </div>

                    <div className="flex-1">
                      <Suspense fallback={<div className="h-full w-full flex items-center justify-center bg-[#1e1e1e] text-gray-500 font-mono text-xs">Loading Editor Environment…</div>}>
                        <Editor height="100%" language={(LANGS.find(l => l.id === (ans.language || 'python'))?.m) || 'python'}
                          value={ans.code || ''} theme="vs-dark"
                          onChange={v => updateAnswer(qIdSafe, 'code', v || '')}
                          onMount={(editor) => {
                            editor.onKeyDown((e) => {
                              const ctrl = e.ctrlKey || e.metaKey;
                              const key = e.browserEvent.key.toLowerCase();
                              if (ctrl && ['c', 'v', 'x', 'a'].includes(key)) {
                                e.preventDefault();
                                e.stopPropagation();

                                const type = key === 'v' ? 'PASTE' : key === 'c' ? 'COPY' : key === 'x' ? 'CUT' : 'SELECT_ALL';
                                showToast(`${type} shortcut is disabled.`, 'error');
                                proctoring.logViolation(`${type}_SHORTCUT`, 'medium', `Attempted ${type} via keyboard shortcut.`);
                              }
                            });
                          }}
                          options={{
                            fontSize: 14, fontFamily: "'JetBrains Mono',monospace", minimap: { enabled: false },
                            scrollBeyondLastLine: false, automaticLayout: true, padding: { top: 12 },
                            lineNumbers: 'on', wordWrap: 'on', tabSize: 2, cursorBlinking: 'smooth', smoothScrolling: true,
                            contextmenu: false, dragAndDrop: false, copyWithSyntaxHighlighting: false,
                          }} />
                      </Suspense>
                    </div>

                    <div className="h-52 border-t border-gray-800 bg-[#0d1117] overflow-auto p-4 flex-shrink-0">
                      {/* Active Results Display */}
                      {!judgeResult && (
                        <>
                          <div className="flex items-center gap-2 mb-3">
                            <input value={codeStdin} onChange={e => setCodeStdin(e.target.value)}
                              className="flex-1 bg-gray-800 border border-gray-700 rounded-md px-3 py-1.5 text-xs text-gray-300 font-mono outline-none focus:border-gray-500 transition-colors"
                              placeholder="Custom stdin input (used if question has no sample test cases)..." />
                          </div>
                          {running && <p className="text-gray-500 text-xs font-mono animate-pulse">Compiling & Running Sample Cases...</p>}
                          {runResult && (
                            runResult.isSampleRun ? (
                              <div className="flex flex-col gap-2.5 animate-in fade-in duration-300">
                                <div className={`p-2.5 rounded-xl border flex items-center justify-between text-xs font-bold ${runResult.error ? 'bg-red-500/10 border-red-500/30 text-red-400' : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'}`}>
                                  <span>{runResult.error ? 'Compilation / Runtime Error' : 'Compiled Successfully'}</span>
                                  <span className="text-[11px] text-gray-400 bg-gray-900/60 px-2.5 py-1 rounded-md border border-gray-700">
                                    Sample Cases Passed: {runResult.sampleResults?.filter(r => r.passed).length} / {runResult.sampleResults?.length} (Testing Only • 0 Marks Awarded)
                                  </span>
                                </div>
                                {runResult.error && (
                                  <pre className="font-mono text-xs text-red-400 bg-red-950/20 border border-red-500/20 p-3 rounded-xl whitespace-pre-wrap">
                                    {runResult.error}
                                  </pre>
                                )}
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                  {runResult.sampleResults?.map((sr, idx) => (
                                    <div key={idx} className={`p-2.5 rounded-xl border text-xs font-mono ${sr.passed ? 'bg-emerald-500/5 border-emerald-500/20' : 'bg-red-500/5 border-red-500/20'}`}>
                                      <div className="flex items-center justify-between font-bold mb-1.5 pb-1 border-b border-gray-800">
                                        <span className="text-gray-300">Sample Case {sr.index}</span>
                                        <span className={sr.passed ? 'text-emerald-400' : 'text-red-400'}>{sr.passed ? '✓ Passed' : '✗ Failed'}</span>
                                      </div>
                                      <div className="space-y-1 text-[11px]">
                                        <div><span className="text-gray-500 font-bold uppercase text-[9px]">Input:</span> <span className="text-gray-300">{sr.input || '(empty)'}</span></div>
                                        <div><span className="text-gray-500 font-bold uppercase text-[9px]">Expected:</span> <span className="text-emerald-400">{sr.expectedOutput}</span></div>
                                        <div><span className="text-gray-500 font-bold uppercase text-[9px]">Actual:</span> <span className={sr.passed ? 'text-emerald-300' : 'text-red-300'}>{sr.actualOutput || sr.error || '(no output)'}</span></div>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              <div className="flex flex-col gap-2 animate-in fade-in duration-300">
                                <pre className={`font-mono text-[12px] whitespace-pre-wrap p-4 rounded-xl border shadow-inner ${runResult.error ? 'text-red-400 bg-red-950/20 border-red-500/20' : 'text-emerald-400 bg-emerald-950/20 border-emerald-500/20'}`}>
                                  {runResult.error || runResult.output || '(No output provided by program)'}
                                </pre>
                              </div>
                            )
                          )}
                        </>
                      )}

                      {judging && <p className="text-gray-500 text-xs font-mono animate-pulse mt-2">Evaluating against test cases...</p>}
                      {judgeResult && (
                        judgeResult.verdict === 'error' ? (
                          <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-red-400 text-xs font-semibold flex items-center gap-2">
                            <AlertCircle size={15} className="flex-shrink-0" />
                            <span>{judgeResult.message || 'Evaluation failed. Please verify your solution and try again.'}</span>
                          </div>
                        ) : (
                          <div className="animate-in slide-in-from-bottom-2 duration-300 space-y-3">
                            <div className={`p-3 rounded-xl border flex items-center justify-between ${
                              judgeResult.verdict === 'accepted' 
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400' 
                                : 'bg-red-500/10 border-red-500/30 text-red-400'
                            }`}>
                              <div className="flex items-center gap-2.5">
                                <span className={`px-2.5 py-1 rounded-md text-[11px] font-black uppercase tracking-wider ${
                                  judgeResult.verdict === 'accepted' 
                                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' 
                                    : 'bg-red-500/20 text-red-300 border border-red-500/30'
                                }`}>
                                  {judgeResult.verdict === 'accepted' ? 'Accepted' : 'Failed'}
                                </span>
                                <span className="text-xs font-bold text-gray-200">
                                  {judgeResult.totalHidden > 0
                                    ? `Hidden Tests: ${judgeResult.passedHidden || 0} / ${judgeResult.totalHidden} Passed`
                                    : `Test Cases: ${judgeResult.passed || 0} / ${judgeResult.total || 0} Passed`}
                                </span>
                              </div>

                              <div className="flex items-center gap-3">
                                {judgeResult.totalSample > 0 && (
                                  <span className="text-[11px] text-gray-400 font-medium hidden sm:inline">
                                    Sample Cases: {judgeResult.passedSample || 0} / {judgeResult.totalSample}
                                  </span>
                                )}
                                <span className="text-xs font-black px-3 py-1 bg-gray-900/80 rounded-lg border border-gray-700 text-emerald-400 font-mono">
                                  Marks: {judgeResult.totalHidden > 0 
                                    ? Math.round(((judgeResult.passedHidden || 0) / judgeResult.totalHidden) * (exam?.questions?.[currentQ]?.points || 10))
                                    : Math.round(((judgeResult.passed || 0) / Math.max(1, judgeResult.total || 1)) * (exam?.questions?.[currentQ]?.points || 10))
                                  } / {exam?.questions?.[currentQ]?.points || 10} pts
                                </span>
                              </div>
                            </div>

                            {judgeResult.results?.length > 0 && (
                              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2.5">
                                {judgeResult.results.map((r, i) => (
                                  <div key={i} className={`p-2.5 border rounded-xl flex-1 ${r.passed ? 'bg-emerald-500/5 border-emerald-500/25' : 'bg-red-500/5 border-red-500/25'}`}>
                                    <div className={`text-xs font-black tracking-wider uppercase flex items-center justify-between ${r.passed ? 'text-emerald-400' : 'text-red-400'}`}>
                                      <span>{r.hidden ? `Hidden Test ${i + 1}` : `Sample Case ${i + 1}`}</span>
                                      <span>{r.passed ? 'Passed' : 'Failed'}</span>
                                    </div>
                                    {r.hidden ? (
                                      <div className="mt-1.5 pt-1.5 border-t border-gray-800 text-[10px] font-mono text-gray-400">
                                        {r.passed ? '✓ Graded (Marks Awarded)' : '✗ Output hidden for security'}
                                      </div>
                                    ) : (
                                      <div className="mt-1.5 pt-1.5 border-t border-gray-800 text-[10px] font-mono text-gray-500">
                                        Sample Test (0 Marks)
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )
                      )}
                    </div>

                  </div>
                </div>
              ) : (
                <div className="flex-1 overflow-auto p-8">
                  <div className="max-w-3xl mx-auto space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="bg-blue-500/20 text-blue-400 text-xs font-bold px-3 py-1 rounded-lg">Q{currentQ + 1} • {q.points} pts • SUBJECTIVE</span>
                      {(() => {
                        const chars = (ans.textAnswer || '').length;
                        const minChars = q.minChars || 1500;
                        const isMet = chars >= minChars;
                        return (
                          <span className={`text-xs font-black px-3 py-1 rounded-lg uppercase tracking-wider ${isMet ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-amber-500/20 text-amber-400 border border-amber-500/30'}`}>
                            {isMet ? 'Minimum Characters Target Met' : `${chars} / ${minChars} Characters`}
                          </span>
                        );
                      })()}
                    </div>
                    <h2 className="text-xl font-bold mt-1 mb-2">{q.title}</h2>
                    {q.description && <p className="text-gray-400 mb-4 whitespace-pre-wrap leading-relaxed">{q.description}</p>}

                    {(() => {
                      const chars = (ans.textAnswer || '').length;
                      const minChars = q.minChars || 1500;
                      const isMet = chars >= minChars;
                      return (
                        <div className="flex items-center justify-between bg-gray-900/60 px-4 py-3 rounded-xl border border-gray-800 text-xs font-bold">
                          <span className="text-gray-400 uppercase tracking-wider font-mono">Character Count</span>
                          <span className={isMet ? 'text-emerald-400' : 'text-amber-400'}>{chars} / {minChars} characters</span>
                        </div>
                      );
                    })()}

                    <textarea value={ans.textAnswer || ''} onChange={e => updateAnswer(qIdSafe, 'textAnswer', e.target.value)}
                      className="w-full h-72 bg-gray-800 border border-gray-700 text-gray-200 p-4 rounded-xl outline-none resize-none font-medium focus:border-blue-500 transition-colors leading-relaxed"
                      placeholder="Type your comprehensive answer here (minimum 1500 characters)..." />
                  </div>
                </div>
              )}


              { }
              <div className="flex items-center justify-between px-6 py-3 bg-gray-900 border-t border-gray-800 flex-shrink-0">
                <button onClick={handlePrev}
                  disabled={currentQ === 0 || isForceSaving}
                  className="bg-gray-800 hover:bg-gray-700 disabled:opacity-30 text-white font-bold py-2 px-6 rounded-lg text-sm transition-all min-w-[120px]">
                  {isForceSaving ? 'Saving...' : '← Previous'}
                </button>
                <span className="text-gray-500 text-sm">{currentQ + 1} / {exam?.questions?.length || 0}</span>
                <button onClick={handleNext}
                  disabled={currentQ === (exam?.questions?.length || 1) - 1 || isForceSaving}
                  className="bg-blue-600 hover:bg-blue-700 disabled:opacity-30 text-white font-bold py-2 px-6 rounded-lg text-sm transition-all min-w-[120px]">
                  {isForceSaving ? 'Saving...' : 'Next →'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      { }
      {confirmModal && (
        <div className="fixed inset-0 z-[400] flex items-center justify-center bg-gray-900/60 backdrop-blur-md animate-in fade-in duration-300">
          <div className="bg-white rounded-[2.5rem] p-10 max-w-md w-full shadow-2xl border border-gray-100 text-center animate-in zoom-in-95 duration-300">
            <div className="w-20 h-20 bg-emerald-50 text-emerald-600 rounded-3xl flex items-center justify-center mx-auto mb-6 shadow-sm border border-emerald-100">
              <CheckCircle2 className="w-10 h-10 text-emerald-600" />
            </div>
            <h3 className="text-xl font-black text-gray-900 uppercase tracking-tight mb-4">Final Submission</h3>
            <p className="text-gray-500 font-medium leading-relaxed mb-10 px-4">{confirmModal.message}</p>
            <div className="flex gap-4">
              <button disabled={isConfirming} onClick={() => setConfirmModal(null)} className="flex-1 px-6 py-4 bg-gray-100 hover:bg-gray-200 text-gray-600 font-black text-[10px] uppercase tracking-widest rounded-2xl transition-all disabled:opacity-50">Go Back</button>
              <button
                disabled={isConfirming}
                onClick={async () => {
                  setIsConfirming(true);
                  try {
                    await confirmModal.onConfirm();
                  } finally {
                    setIsConfirming(false);
                    setConfirmModal(null);
                  }
                }}
                className="flex-1 px-6 py-4 bg-[#1A5F53] hover:bg-[#134d42] text-white font-black text-[10px] uppercase tracking-widest rounded-2xl shadow-lg shadow-emerald-900/20 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {isConfirming ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                    Processing...
                  </>
                ) : 'Submit Now'}
              </button>
            </div>
          </div>
        </div>
      )}

      { }
      {toast && (
        <div className="fixed top-10 left-1/2 -translate-x-1/2 z-[300] animate-in slide-in-from-top-10 duration-500">
          <div className={`px-8 py-4 rounded-2xl shadow-2xl flex items-center gap-4 border backdrop-blur-md ${toast.type === 'error' ? 'bg-red-600/90 border-red-400 text-white' :
            toast.type === 'success' ? 'bg-emerald-600/90 border-emerald-400 text-white' :
              'bg-gray-900/90 border-gray-700 text-white'
            }`}>
            <span className="font-bold text-sm">{toast.message}</span>
            <button onClick={() => setToast(null)} className="hover:opacity-70 transition-opacity font-bold">×</button>
          </div>
        </div>
      )}
    </React.Fragment>
  );
};