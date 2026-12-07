"""Local soundtrack matching and strong-onset detection; no model downloads."""
import json, subprocess, sys
import numpy as np

RATE, HOP, WINDOW = 8000, 160, 512

def features(path, start, duration):
    result = subprocess.run(['ffmpeg', '-v', 'error', '-ss', str(start), '-i', path, '-t', str(duration), '-vn', '-ac', '1', '-ar', str(RATE), '-f', 'f32le', 'pipe:1'], capture_output=True, check=True, timeout=90)
    audio = np.frombuffer(result.stdout, dtype='<f4')
    if len(audio) < WINDOW: raise ValueError('Not enough audio to analyse.')
    frames = np.lib.stride_tricks.sliding_window_view(audio, WINDOW)[::HOP]
    spectrum = abs(np.fft.rfft(frames * np.hanning(WINDOW), axis=1))
    edges = np.unique(np.geomspace(3, WINDOW // 2, 25).astype(int))
    bands = np.stack([np.log1p(spectrum[:, a:b].mean(axis=1) * 30) for a,b in zip(edges[:-1], edges[1:])], axis=1)
    return bands

def match(song, clip):
    if len(clip) > len(song): raise ValueError('The soundtrack is shorter than the reference clip.')
    # Remove steady room colour and normalize frequency bands before correlation.
    mean, scale = song.mean(axis=0), song.std(axis=0) + .05
    a = (song - mean) / scale
    b = (clip - clip.mean(axis=0)) / (clip.std(axis=0) + .05)
    n, m = len(a), len(b)
    size = 1 << (n+m-1).bit_length()
    corr = np.fft.irfft(np.fft.rfft(a, size, axis=0) * np.fft.rfft(b[::-1], size, axis=0), size, axis=0).sum(axis=1)[m-1:n]
    cumulative = np.r_[0, np.cumsum((a*a).sum(axis=1))]
    energy = cumulative[m:] - cumulative[:-m]
    sums = np.vstack([np.zeros(a.shape[1]), np.cumsum(a,axis=0)])
    energy -= ((sums[m:] - sums[:-m])**2).sum(axis=1)/m
    scores = corr / np.sqrt(np.maximum(energy, 1e-9) * max(float((b*b).sum()), 1e-9))
    best = int(np.argmax(scores)); score = float(scores[best])
    alternatives = scores.copy(); alternatives[max(0,best-100):best+101] = -1
    gap = score - float(alternatives.max())
    return {'songTime': round(best * HOP/RATE, 3), 'score': round(score,3), 'reliable': score >= .30 and gap >= .035, 'gap': round(gap,3)}

def beats(song):
    onset = np.maximum(np.diff(song, axis=0),0).mean(axis=1)
    if not len(onset) or onset.max() < 1e-6: return []
    candidates = np.where((onset[1:-1] > onset[:-2]) & (onset[1:-1] >= onset[2:]) & (onset[1:-1] > np.percentile(onset,70)))[0]+1
    picked=[]
    for i in sorted(candidates, key=lambda i: -onset[i]):
        if all(abs(i-j)>=12 for j in picked): picked.append(int(i))
    return [round((i+1)*HOP/RATE,3) for i in sorted(picked)]

def verified_match(song, path, start, span):
    if span < 2:
        return {'reliable': False, 'reason': 'Clip is under two seconds.'}
    window = min(12, span / 2) if span >= 4 else span
    offsets = [0] if span < 4 else [0, span - window]
    if span > 30: offsets.insert(1, (span - window) / 2)
    matches = [match(song, features(path, start + offset, window)) for offset in offsets]
    if not all(item['reliable'] for item in matches):
        return {'reliable': False, 'reason': 'No confident match across the clip.'}
    origins = [item['songTime'] - offset for item, offset in zip(matches, offsets)]
    if max(origins) - min(origins) > .16:
        return {'reliable': False, 'reason': 'Timing differs across the clip; possible drift or repeated lyrics.'}
    origin = float(np.median(origins))
    if origin < -.02 or origin + span > len(song) * HOP/RATE + .1:
        return {'reliable': False, 'reason': 'The full clip does not fit inside the song.'}
    if span < 4 and matches[0]['score'] < .4:
        return {'reliable': False, 'reason': 'Short clip needs a stronger match.'}
    return {'reliable': True, 'songTime': round(max(0, origin), 3), 'score': min(item['score'] for item in matches)}

if __name__ == '__main__':
    try:
        request=json.load(open(sys.argv[1]))
        song=features(request['song'],0,request['duration'])
        if request['mode']=='beats': result={'beats':beats(song)}
        elif request.get('span') is not None: result=verified_match(song,request['clip'],request['start'],request['span'])
        else: result=match(song,features(request['clip'],request['start'],request['length']))
        print(json.dumps(result))
    except Exception as error:
        print(str(error), file=sys.stderr); sys.exit(1)
