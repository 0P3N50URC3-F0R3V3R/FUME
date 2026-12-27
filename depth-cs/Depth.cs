using System.Runtime.InteropServices;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;
using SkiaSharp;

namespace Fume;

static class Depth
{
    const int Width = 384; // the client samples the picture on a coarser grid than this

    static readonly double[] Mean = [0.485, 0.456, 0.406];
    static readonly double[] Std = [0.229, 0.224, 0.225];

    // Cover file in, PNG out.
    public static byte[] Make(InferenceSession session, byte[] cover)
    {
        var (rgb, width, height) = Decode(cover);
        var scale = 518.0 / Math.Min(width, height);
        int w = Side(width * scale), h = Side(height * scale);
        var pixels = Resize(rgb, width, height, 3, w, h);

        var input = new DenseTensor<float>([1, 3, h, w]);
        var x = input.Buffer.Span;
        for (var c = 0; c < 3; c++)
            for (var i = 0; i < w * h; i++)
                x[c * w * h + i] = (float)((pixels[i * 3 + c] / 255f - Mean[c]) / Std[c]);

        using var results = session.Run([NamedOnnxValue.CreateFromTensor(session.InputMetadata.Keys.First(), input)]);
        var d = results.First().AsTensor<float>();
        var values = d.ToArray();
        var sorted = (float[])values.Clone();
        Array.Sort(sorted);
        double low = Percentile(sorted, 1), high = Percentile(sorted, 99);

        var grey = new byte[values.Length];
        for (var i = 0; i < values.Length; i++)
            grey[i] = (byte)(Math.Clamp((values[i] - low) / (high - low + 1e-9), 0, 1) * 255);

        var outWidth = Math.Min(Width, width);
        var outHeight = Math.Max(1, (int)Math.Round((double)outWidth * height / width));
        var dims = d.Dimensions;
        return Png(Resize(grey, dims[^1], dims[^2], 1, outWidth, outHeight), outWidth, outHeight);
    }

    static int Side(double side) => Math.Max(14, (int)Math.Round(side / 14) * 14);

    // Linear between the two nearest ranks, as numpy does.
    static double Percentile(float[] sorted, double percent)
    {
        var at = percent / 100 * (sorted.Length - 1);
        var below = (int)at;
        var above = Math.Min(below + 1, sorted.Length - 1);
        return sorted[below] + (at - below) * ((double)sorted[above] - sorted[below]);
    }

    // The stored colours as they are: alpha is dropped, not blended, and no colour profile or EXIF turn is applied.
    static (byte[] Rgb, int Width, int Height) Decode(byte[] file)
    {
        using var data = SKData.CreateCopy(OpaqueGif(file));
        using var codec = SKCodec.Create(data) ?? throw new InvalidDataException("not a picture");
        var info = new SKImageInfo(codec.Info.Width, codec.Info.Height, SKColorType.Rgba8888, SKAlphaType.Unpremul);
        using var bitmap = new SKBitmap(info);
        var result = codec.GetPixels(info, bitmap.GetPixels());
        if (result != SKCodecResult.Success) throw new InvalidDataException($"cannot read the picture ({result})");
        var rgba = bitmap.GetPixelSpan();
        var rgb = new byte[info.Width * info.Height * 3];
        for (var i = 0; i < info.Width * info.Height; i++) rgba.Slice(i * 4, 3).CopyTo(rgb.AsSpan(i * 3));
        return (rgb, info.Width, info.Height);
    }

    // Skia loses the colour of a GIF's transparent pixels, so the first frame's transparency is switched off.
    static byte[] OpaqueGif(byte[] file)
    {
        if (file.Length < 13 || !file.AsSpan(0, 4).SequenceEqual("GIF8"u8)) return file;
        var at = 13 + ((file[10] & 0x80) != 0 ? 3 << ((file[10] & 7) + 1) : 0);
        // Extension blocks up to the first image; a graphic control extension carries the transparency flag.
        while (at + 3 < file.Length && file[at] == 0x21)
        {
            if (file[at + 1] == 0xF9)
            {
                var opaque = (byte[])file.Clone();
                opaque[at + 3] &= 0xFE;
                return opaque;
            }
            at += 2;
            while (at < file.Length && file[at] != 0) at += file[at] + 1;
            at++;
        }
        return file;
    }

    // Pillow's bicubic resize (a = -0.5, the filter widened when shrinking, 22-bit fixed point), so that
    // the pictures match the ones the model was tried with.
    static byte[] Resize(byte[] source, int width, int height, int channels, int toWidth, int toHeight)
    {
        var across = source;
        if (toWidth != width)
        {
            across = new byte[toWidth * height * channels];
            var taps = Taps(width, toWidth);
            for (var y = 0; y < height; y++)
                for (var x = 0; x < toWidth; x++)
                    for (var c = 0; c < channels; c++)
                        across[(y * toWidth + x) * channels + c] =
                            Sum(source, (y * width + taps[x].First) * channels + c, channels, taps[x].Weights);
        }
        if (toHeight == height) return across;
        var down = new byte[toWidth * toHeight * channels];
        var rows = Taps(height, toHeight);
        var stride = toWidth * channels;
        for (var y = 0; y < toHeight; y++)
            for (var i = 0; i < stride; i++)
                down[y * stride + i] = Sum(across, rows[y].First * stride + i, stride, rows[y].Weights);
        return down;
    }

    static byte Sum(byte[] source, int at, int step, int[] weights)
    {
        var sum = 1 << 21;
        foreach (var weight in weights) { sum += source[at] * weight; at += step; }
        return (byte)Math.Clamp(sum >> 22, 0, 255);
    }

    static (int First, int[] Weights)[] Taps(int from, int to)
    {
        var scale = (double)from / to;
        var filterScale = Math.Max(scale, 1);
        var support = 2 * filterScale;
        var taps = new (int, int[])[to];
        for (var i = 0; i < to; i++)
        {
            var centre = (i + 0.5) * scale;
            var first = Math.Max(0, (int)(centre - support + 0.5));
            var end = Math.Min(from, (int)(centre + support + 0.5));
            var weights = new double[end - first];
            for (var k = 0; k < weights.Length; k++) weights[k] = Cubic((k + first - centre + 0.5) / filterScale);
            var total = weights.Sum();
            taps[i] = (first, Array.ConvertAll(weights, v => (int)Math.Round(v / total * (1 << 22), MidpointRounding.AwayFromZero)));
        }
        return taps;
    }

    static double Cubic(double x)
    {
        const double a = -0.5;
        x = Math.Abs(x);
        if (x < 1) return ((a + 2) * x - (a + 3)) * x * x + 1;
        return x < 2 ? (((x - 5) * x + 8) * x - 4) * a : 0;
    }

    static byte[] Png(byte[] grey, int width, int height)
    {
        using var bitmap = new SKBitmap(new SKImageInfo(width, height, SKColorType.Gray8, SKAlphaType.Opaque));
        for (var y = 0; y < height; y++)
            Marshal.Copy(grey, y * width, bitmap.GetPixels() + y * bitmap.RowBytes, width);
        using var png = bitmap.Encode(SKEncodedImageFormat.Png, 100);
        return png.ToArray();
    }
}
