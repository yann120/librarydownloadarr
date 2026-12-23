import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { Transcodes } from '../../pages/Transcodes';
import { api } from '../../services/api';

vi.mock('../../components/Header', () => ({ Header: () => null }));
vi.mock('../../components/Sidebar', () => ({ Sidebar: () => null }));

it('offers a native download for a completed episode without buffering the video', async () => {
  vi.spyOn(api, 'getAllTranscodes').mockResolvedValue([]);
  vi.spyOn(api, 'getTranscodeJobs').mockResolvedValue([{
    id: 'job-1', userId: 'user-1', ratingKey: '1909', resolutionId: '720p',
    mediaType: 'episode', mediaTitle: 'Silo', parentIndex: 3, index: 1,
    filename: 'Silo-S03E01.mp4', status: 'completed', progress: 100, createdAt: Date.now(),
  }]);

  render(<MemoryRouter><Transcodes /></MemoryRouter>);

  const link = await screen.findByRole('link', { name: /Download/ });
  expect(link).toHaveAttribute('href', '/api/transcodes/job-1/download');
  expect(link).toHaveAttribute('download', 'Silo-S03E01.mp4');
});
