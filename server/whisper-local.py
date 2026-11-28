import json
import os
import sys

try:
    import av
    from faster_whisper import WhisperModel
except ImportError:
    print('Local Whisper needs faster-whisper. Run: python -m pip install faster-whisper', file=sys.stderr)
    raise SystemExit(2)

# faster-whisper 1.2 passes metadata_errors, which PyAV 19 removed.
_av_open = av.open


def _open_compat(*args, **kwargs):
    try:
        return _av_open(*args, **kwargs)
    except TypeError as e:
        if 'metadata_errors' not in str(e) or 'metadata_errors' not in kwargs:
            raise
        kwargs.pop('metadata_errors', None)
        return _av_open(*args, **kwargs)


av.open = _open_compat


def main():
    if len(sys.argv) != 4:
        print('usage: whisper-local.py <audio> <model> <language>', file=sys.stderr)
        return 2
    path, model_name, language = sys.argv[1:4]
    if not os.path.isfile(path):
        print('Audio file not found.', file=sys.stderr)
        return 2
    device = os.environ.get('JARVIS_WHISPER_DEVICE') or 'cpu'
    compute = os.environ.get('JARVIS_WHISPER_COMPUTE') or ('float16' if device == 'cuda' else 'int8')
    model = WhisperModel(model_name, device=device, compute_type=compute)
    segments, info = model.transcribe(
        path,
        language=language or None,
        vad_filter=True,
        beam_size=5,
        condition_on_previous_text=False,
    )
    text = ''.join(segment.text for segment in segments).strip()
    sys.stdout.write(json.dumps({'text': text, 'language': info.language or ''}))
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as e:
        print('Local Whisper failed: ' + str(e), file=sys.stderr)
        raise SystemExit(1)
