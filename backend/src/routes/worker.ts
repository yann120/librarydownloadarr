import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import axios from 'axios';
import { DatabaseService } from '../models/database';
import { logger } from '../utils/logger';
import { WorkerAuthRequest, createWorkerAuthMiddleware } from '../middleware/workerAuth';
import { transcodeManager, validateTranscodeOutput } from '../services/transcodeManager';
import { plexService } from '../services/plexService';

export const createWorkerRouter = (db: DatabaseService) => {
  const router = Router();
  const workerAuth = createWorkerAuthMiddleware(db);

  const uploadLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });

  // POST /api/worker/register - Worker announces itself
  router.post('/register', workerAuth, (req: WorkerAuthRequest, res) => {
    try {
      const { id, name, capabilities } = req.body;

      if (!id || !name) {
        return res.status(400).json({ error: 'Worker id and name are required' });
      }

      const worker = db.createWorker({
        id,
        name,
        capabilities: capabilities ? JSON.stringify(capabilities) : undefined,
      });

      logger.info('Worker registered', { workerId: id, name, capabilities });
      db.logAuditEvent('worker_registered', undefined, undefined, req.ip, { workerId: id, name });

      return res.json({ worker });
    } catch (error) {
      logger.error('Failed to register worker', { error });
      return res.status(500).json({ error: 'Failed to register worker' });
    }
  });

  // GET /api/worker/claim - Atomically claim next pending job
  router.get('/claim', workerAuth, async (req: WorkerAuthRequest, res) => {
    try {
      const workerId = req.workerId;
      if (!workerId) {
        return res.status(400).json({ error: 'X-Worker-Id header required' });
      }

      // Verify worker exists
      const worker = db.getWorker(workerId);
      if (!worker) {
        return res.status(404).json({ error: 'Worker not registered' });
      }

      // Atomically claim next pending job
      const job = db.claimTranscodeJobForWorker(workerId);
      if (!job) {
        return res.status(204).send();
      }

      // Resolve metadata server-side so we don't leak the Plex token to workers
      const plexToken = db.getSetting('plex_token');
      const serverUrl = db.getSetting('plex_url');
      if (!serverUrl || !plexToken) {
        db.resetStaleWorkerJob(job.id);
        return res.status(500).json({ error: 'Plex server not configured' });
      }

      let durationSeconds = 0;
      try {
        plexService.setServerConnection(serverUrl, plexToken);
        const metadata = await plexService.getMediaMetadata(job.ratingKey, plexToken);
        durationSeconds = (metadata.duration || 0) / 1000;
      } catch (err) {
        logger.warn('Failed to resolve duration for worker job', { jobId: job.id });
      }

      logger.info('Job claimed by worker', {
        jobId: job.id,
        workerId,
        title: job.mediaTitle,
      });

      return res.json({
        job: {
          id: job.id,
          ratingKey: job.ratingKey,
          resolutionId: job.resolutionId,
          resolutionLabel: job.resolutionLabel,
          resolutionHeight: job.resolutionHeight,
          maxBitrate: job.maxBitrate,
          mediaTitle: job.mediaTitle,
          mediaType: job.mediaType,
          filename: job.filename,
          durationSeconds,
        },
      });
    } catch (error) {
      logger.error('Failed to claim job', { error });
      return res.status(500).json({ error: 'Failed to claim job' });
    }
  });

  // GET /api/worker/jobs/:jobId/source - Proxy download of source file from Plex
  // Workers use this instead of accessing Plex directly (avoids leaking admin token)
  router.get('/jobs/:jobId/source', workerAuth, async (req: WorkerAuthRequest, res) => {
    try {
      const { jobId } = req.params;
      const workerId = req.workerId;

      const job = db.getTranscodeJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (!workerId || job.workerId !== workerId) {
        return res.status(403).json({ error: 'Job not assigned to this worker' });
      }

      const serverUrl = db.getSetting('plex_url');
      const plexToken = db.getSetting('plex_token');
      if (!serverUrl || !plexToken) {
        return res.status(500).json({ error: 'Plex server not configured' });
      }

      plexService.setServerConnection(serverUrl, plexToken);
      // Resolve part key from Plex metadata
      const metadata = await plexService.getMediaMetadata(job.ratingKey, plexToken);
      const partKey = metadata.Media?.[0]?.Part?.[0]?.key;
      if (!partKey) {
        return res.status(404).json({ error: 'Could not find media part key' });
      }

      // Stream the file from Plex to the worker
      const downloadUrl = plexService.getDownloadUrl(partKey);
      const plexResponse = await axios({
        method: 'GET',
        url: downloadUrl,
        responseType: 'stream',
        maxRedirects: 0,
        headers: { 'X-Plex-Token': plexToken },
      });

      // Forward content headers
      if (plexResponse.headers['content-length']) {
        res.setHeader('Content-Length', String(plexResponse.headers['content-length']));
      }
      if (plexResponse.headers['content-type']) {
        res.setHeader('Content-Type', String(plexResponse.headers['content-type']));
      }

      plexResponse.data.pipe(res);
      return;
    } catch (error) {
      logger.error('Failed to proxy source file', { error });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to download source file' });
      }
      return;
    }
  });

  // PUT /api/worker/jobs/:jobId/progress - Report transcode progress
  router.put('/jobs/:jobId/progress', workerAuth, (req: WorkerAuthRequest, res) => {
    try {
      const { jobId } = req.params;
      const { progress } = req.body;
      const workerId = req.workerId;

      const job = db.getTranscodeJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // If job was cancelled, tell worker to abort
      if (job.status === 'cancelled') {
        return res.status(410).json({ error: 'Job was cancelled' });
      }

      // Verify this worker owns the job
      if (!workerId || job.workerId !== workerId) {
        return res.status(403).json({ error: 'Job not assigned to this worker' });
      }

      // Update progress
      if (typeof progress === 'number' && progress >= 0 && progress <= 100) {
        db.updateTranscodeJobProgress(jobId, progress);
      }

      // Update worker heartbeat
      if (workerId) {
        const worker = db.getWorker(workerId);
        if (worker) {
          db.updateWorkerHeartbeat(workerId, worker.activeJobs);
        }
      }

      return res.json({ status: 'ok' });
    } catch (error) {
      logger.error('Failed to update progress', { error });
      return res.status(500).json({ error: 'Failed to update progress' });
    }
  });

  // POST /api/worker/jobs/:jobId/complete - Upload completed transcode
  router.post('/jobs/:jobId/complete', uploadLimit, workerAuth, (req: WorkerAuthRequest, res, next) => {
    const { jobId } = req.params;
    const workerId = req.workerId;
    const job = db.getTranscodeJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (!workerId || job.workerId !== workerId) {
      return res.status(403).json({ error: 'Job not assigned to this worker' });
    }
    if (job.status !== 'transcoding') {
      return res.status(409).json({ error: 'Job is no longer active' });
    }

    const worker = db.getWorker(workerId);
    if (worker) db.updateWorkerHeartbeat(workerId, worker.activeJobs);

    const cacheDir = transcodeManager.getCacheDir();
    const uploadId = randomUUID();
    const filename = `worker-${uploadId}.tmp`;
    const storage = multer.diskStorage({
      destination: cacheDir,
      filename: (_req, _file, cb) => cb(null, filename),
    });
    const upload = multer({
      storage,
      limits: { fileSize: 50 * 1024 * 1024 * 1024, files: 1, fields: 0 },
    });

    return upload.single('file')(req, res, error => {
      if (error) return next(error);
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

      const tempPath = path.join(cacheDir, filename);
      const finalPath = path.join(cacheDir, `worker-${uploadId}.mp4`);
      let cleanupPath: string | undefined = tempPath;
      try {
        // The job can be cancelled or reassigned during a long upload.
        const current = db.getTranscodeJob(jobId);
        if (current?.status !== 'transcoding' || current.workerId !== workerId ||
            current.assignedAt !== job.assignedAt) {
          return res.status(409).json({ error: 'Job assignment changed' });
        }

        const validationError = validateTranscodeOutput(tempPath, 0);
        if (validationError) return res.status(422).json({ error: validationError });

        fs.renameSync(tempPath, finalPath);
        cleanupPath = finalPath;
        transcodeManager.handleWorkerJobComplete(jobId, finalPath, req.file.size);
        cleanupPath = undefined;
        return res.json({ status: 'completed' });
      } catch (error) {
        logger.error('Failed to complete job', { error });
        return res.status(500).json({ error: 'Failed to complete job' });
      } finally {
        if (cleanupPath) {
          try {
            fs.rmSync(cleanupPath, { force: true });
          } catch (error) {
            logger.warn('Failed to clean up worker upload', { error });
          }
        }
      }
    });
  });

  // POST /api/worker/jobs/:jobId/error - Report transcoding failure
  router.post('/jobs/:jobId/error', workerAuth, (req: WorkerAuthRequest, res) => {
    try {
      const { jobId } = req.params;
      const { error: errorMessage } = req.body;
      const workerId = req.workerId;

      const job = db.getTranscodeJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (!workerId || job.workerId !== workerId) {
        return res.status(403).json({ error: 'Job not assigned to this worker' });
      }

      db.updateTranscodeJobStatus(jobId, 'error', {
        error: errorMessage || 'Worker reported error',
      });

      logger.error('Worker reported transcode error', {
        jobId,
        workerId,
        error: errorMessage,
        title: job.mediaTitle,
      });

      return res.json({ status: 'error recorded' });
    } catch (error) {
      logger.error('Failed to report error', { error });
      return res.status(500).json({ error: 'Failed to report error' });
    }
  });

  // POST /api/worker/heartbeat - Periodic heartbeat
  router.post('/heartbeat', workerAuth, (req: WorkerAuthRequest, res) => {
    try {
      const workerId = req.workerId;
      if (!workerId) {
        return res.status(400).json({ error: 'X-Worker-Id header required' });
      }

      const worker = db.getWorker(workerId);
      if (!worker) {
        return res.status(404).json({ error: 'Worker not registered' });
      }

      const { activeJobs } = req.body;
      db.updateWorkerHeartbeat(workerId, typeof activeJobs === 'number' ? activeJobs : 0);

      return res.json({ status: 'ok' });
    } catch (error) {
      logger.error('Failed to process heartbeat', { error });
      return res.status(500).json({ error: 'Failed to process heartbeat' });
    }
  });

  return router;
};
