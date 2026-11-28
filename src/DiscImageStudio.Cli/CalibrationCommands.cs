using System.Globalization;
using System.Numerics;
using System.Text.Json;
using DiscImageStudio.Cd;
using DiscImageStudio.Core;
using DiscImageStudio.Core.Calibration;
using DiscImageStudio.Dvd;
using DiscImageStudio.ImageIO;

namespace DiscImageStudio.Cli;

/// <summary>
/// Headless DVD calibration workflow for the Raspberry Pi web front end.
/// Each command reads one JSON request file and writes one JSON result file, so the
/// browser-side point editor can drive the same Core fitters the WPF workspace uses:
///   calib-target  : coarse (AngleSweepBands), boundary (WavyBoundary) or fine
///                   (ReferenceCross) target ISO plus its .calibration.json record
///   calib-rectify : photo outer-edge / centre-hole pixels to a disc-mm homography
///   calib-coarse  : six band edges on one ray to radii, refined by the angle marks
///   calib-fit     : rectified curve points or boundary segments (mm, Y down) to fitted parameters
///   pitch-twist   : how far each radius turns when the pitch coefficients change (slider preview)
/// DVD and CD are wired up here; Blu-ray stays in the desktop application.
/// </summary>
internal static class CalibrationCommands
{
    private const double AcceptedRmsMm = 0.35;
    private const double AcceptedMaxMm = 0.8;
    private const int MaxOutlinePoints = 1500;

    internal static readonly (string Name, string Description)[] Commands =
    [
        ("calib-target", "Write a DVD (.iso) or CD (.raw) calibration target and its record"),
        ("calib-rectify", "Fit the photo homography from outer-edge and centre-hole pixel points"),
        ("calib-coarse", "Estimate radii from six wide-band edges and the angle marks"),
        ("calib-fit", "Fit radii and cubic pitch from a crosshair arm or boundary segments"),
        ("pitch-twist", "Angle change per radius for small pitch-coefficient changes (degrees per ppm)"),
    ];

    internal static bool Handles(string command) =>
        Commands.Any(entry => entry.Name.Equals(command, StringComparison.OrdinalIgnoreCase));

    internal static int Run(string[] arguments)
    {
        string command = arguments[0].ToLowerInvariant();
        Dictionary<string, string> options = ParseOptions(arguments.AsSpan(1));
        return command switch
        {
            "calib-target" => Target(options),
            "calib-rectify" => Rectify(options),
            "calib-coarse" => Coarse(options),
            "calib-fit" => Fit(options),
            "pitch-twist" => PitchTwist(options),
            _ => throw new ArgumentException($"Unknown calibration command '{arguments[0]}'."),
        };
    }

    // --input request.json --iso-output target.iso (DVD) | target.raw (CD audio, big-endian)
    // { kind?: "dvd" | "cd", innerRadiusMm, outerRadiusMm, totalSectors, usableSectors?,
    //   channelBitNm? (DVD), velocityMmPerSecond? (CD, default 1200),
    //   pitchLinear?, pitchQuadratic?, pitchCubic?, artwork?: "fine" | "boundary" | "coarse" }
    private static int Target(Dictionary<string, string> options)
    {
        using JsonDocument request = ReadRequest(options);
        JsonElement root = request.RootElement;
        string isoPath = Path.GetFullPath(Require(options, "iso-output"));
        string recordPath = Path.ChangeExtension(isoPath, ".calibration.json");
        if (File.Exists(isoPath) || File.Exists(recordPath))
            throw new IOException($"Refusing to overwrite an existing calibration output: {isoPath}");

        bool cd = root.TryGetProperty("kind", out JsonElement kindName) && kindName.ValueKind == JsonValueKind.String
            && kindName.GetString()!.Equals("cd", StringComparison.OrdinalIgnoreCase);
        string extension = Path.GetExtension(isoPath).ToLowerInvariant();
        if (cd ? extension != ".raw" : extension != ".iso")
            throw new ArgumentException(cd ? "CD targets are written as .raw audio." : "DVD targets are written as .iso.");
        long totalSectors = root.GetProperty("totalSectors").GetInt64();
        long? usableSectors = root.TryGetProperty("usableSectors", out JsonElement usable)
            && usable.ValueKind == JsonValueKind.Number ? usable.GetInt64() : null;
        CalibrationParameters parameters = new(
            cd ? CalibrationDiscKind.Cd : CalibrationDiscKind.Dvd,
            root.GetProperty("innerRadiusMm").GetDouble(),
            root.GetProperty("outerRadiusMm").GetDouble(),
            totalSectors,
            cd ? OptionalDouble(root, "velocityMmPerSecond", CdDiscParameters.StandardLinearVelocityMmPerSecond)
                : OptionalDouble(root, "channelBitNm", DvdStreamingOptions.StandardChannelBitLengthNm),
            OptionalDouble(root, "pitchLinear", 0),
            OptionalDouble(root, "pitchQuadratic", 0),
            OptionalDouble(root, "pitchCubic", 0),
            UsableSectors: usableSectors);
        parameters.Validate();

        string stage = root.TryGetProperty("artwork", out JsonElement artworkName) && artworkName.ValueKind == JsonValueKind.String
            ? artworkName.GetString()!.ToLowerInvariant() : "fine";
        CalibrationArtwork artwork = stage switch
        {
            "fine" or "reference-cross" => CalibrationArtwork.ReferenceCross,
            "boundary" or "wavy-boundary" => CalibrationArtwork.WavyBoundary,
            "coarse" or "angle-sweep" => CalibrationArtwork.AngleSweepBands,
            _ => throw new ArgumentException($"Unknown artwork '{stage}'. Use coarse, boundary or fine."),
        };
        if (artwork == CalibrationArtwork.AngleSweepBands && !CalibrationWideBandPattern.SupportsAngleSweep(parameters))
            throw new ArgumentException("These disc parameters do not support the coarse angle-band target.");

        CalibrationTarget target = CalibrationTarget.Create(parameters, artwork: artwork);

        string? directory = Path.GetDirectoryName(isoPath);
        if (directory is not null) Directory.CreateDirectory(directory);
        try
        {
            if (cd)
            {
                // CD-DA with the standard delay interleave; .raw is big-endian, which is what
                // cdrecord/wodim/cdrskin -audio expect without -swab.
                CdTrackGenerator.GeneratePattern(target, isoPath, interleave: true);
            }
            else
            {
                DvdStreamingOptions dvd = new(
                    checked((uint)parameters.Sectors),
                    parameters.InnerRadiusMm,
                    parameters.OuterRadiusMm,
                    parameters.LinearDensity,
                    0,
                    PitchLinear: parameters.PitchLinear,
                    PitchQuadratic: parameters.PitchQuadratic,
                    PitchCubic: parameters.PitchCubic,
                    ReadCompatibility: parameters.DvdReadCompatibility,
                    UsableSectors: parameters.UsableSectors is { } value ? checked((uint)value) : null,
                    ReadCompatibilityMode: target.EffectiveDvdReadCompatibilityMode);
                DvdImageGenerator.GenerateCalibration(target, isoPath, dvd);
            }
            // Same initial search settings the desktop workspace uses for each stage.
            CalibrationFitOptions fitOptions = artwork == CalibrationArtwork.WavyBoundary
                ? new CalibrationFitOptions(RadiusRangeMm: 0.01, AutoRange: false)
                : new CalibrationFitOptions(RadiusRangeMm: 0.02);
            CalibrationSession session = new(target, [], fitOptions, CdInterleave: true);
            CalibrationSessionJson.Save(recordPath, session);
        }
        catch
        {
            // A half-written ISO without its record cannot be interpreted later.
            TryDelete(isoPath);
            TryDelete(recordPath);
            throw;
        }

        WriteResult(options, writer =>
        {
            writer.WriteBoolean("succeeded", true);
            writer.WriteString("iso", isoPath);
            writer.WriteString("record", recordPath);
            writer.WriteString("targetId", target.Id);
            writer.WriteString("artwork", target.Artwork.ToString());
            WriteParameters(writer, "parameters", parameters);
        });
        Console.WriteLine($"calibration target written: {isoPath}");
        return 0;
    }

    // --input request.json --output result.json
    // { outer: [[x,y],...], hole: [[x,y],...], discRadiusMm?: 60, holeRadiusMm?: 7.5 }
    private static int Rectify(Dictionary<string, string> options)
    {
        using JsonDocument request = ReadRequest(options);
        JsonElement root = request.RootElement;
        CalibrationPoint[] outer = ReadPoints(root.GetProperty("outer"));
        CalibrationPoint[] hole = ReadPoints(root.GetProperty("hole"));
        double discRadius = OptionalDouble(root, "discRadiusMm", 60);
        double holeRadius = OptionalDouble(root, "holeRadiusMm", 7.5);

        CalibrationPhotoFitResult fit = CalibrationPhotoRectifier.Fit(outer, hole, discRadius, holeRadius);
        bool usable = fit.Succeeded && fit.Transform is { } transform && transform.IsValidForDisc(discRadius);
        WriteResult(options, writer =>
        {
            writer.WriteBoolean("succeeded", usable);
            writer.WriteString("message", fit.Message);
            writer.WriteNumber("outerRmsPixels", Finite(fit.OuterRmsPixels));
            writer.WriteNumber("holeRmsPixels", Finite(fit.HoleRmsPixels));
            if (usable && fit.Transform is { } accepted)
            {
                writer.WriteStartArray("discToSourceMatrix9");
                foreach (double value in accepted.DiscToSourceMatrix9) writer.WriteNumberValue(value);
                writer.WriteEndArray();
            }
        });
        Console.WriteLine(usable
            ? string.Create(CultureInfo.InvariantCulture,
                $"rectified: outer rms {fit.OuterRmsPixels:0.0} px, hole rms {fit.HoleRmsPixels:0.0} px")
            : $"rectification failed: {fit.Message}");
        return usable ? 0 : 2;
    }

    // --session target.calibration.json --input request.json --output result.json
    // Crosshair (fine) record:  { points: [[xMm,yMm],...] inside to outside, fitPitch?, autoRange?, radiusRangeMm? }
    // Boundary record:          { segments: [[[xMm,yMm],...], ...] } each a continuous traced boundary piece
    // Coordinates are rectified millimetres from the disc centre, Y down.
    private static int Fit(Dictionary<string, string> options)
    {
        CalibrationSession session = CalibrationSessionJson.Load(Require(options, "session"));
        CalibrationTarget target = session.Target;
        if (target.Parameters.Kind == CalibrationDiscKind.BluRay)
            throw new ArgumentException("calib-fit supports DVD and CD calibration records; use the desktop app for Blu-ray.");
        if (!target.HasCrossArms && !target.HasBoundaryPattern)
            throw new ArgumentException("This record has no crosshair or boundary to trace; use calib-coarse for band targets.");

        using JsonDocument request = ReadRequest(options);
        JsonElement root = request.RootElement;
        CalibrationFitResult result;
        double usedRange;
        CalibrationPoint[] points;
        int armCount;
        if (target.HasBoundaryPattern)
        {
            if (!root.TryGetProperty("segments", out JsonElement segmentArray) || segmentArray.ValueKind != JsonValueKind.Array)
                throw new ArgumentException("Boundary records need 'segments': a list of point lists.");
            var segments = new List<CalibrationBoundarySegment>();
            foreach (JsonElement segment in segmentArray.EnumerateArray())
            {
                CalibrationPoint[] segmentPoints = ReadPoints(segment);
                if (segmentPoints.Length > 0) segments.Add(new CalibrationBoundarySegment(segments.Count, segmentPoints));
            }
            // Desktop defaults for boundary records: fixed ±0.01 mm box, no pitch refit.
            CalibrationFitOptions fitOptions = (session.FitOptions ?? new CalibrationFitOptions(RadiusRangeMm: 0.01)) with
            {
                SearchCenter = null,
                RadiusRangeMm = Math.Min(OptionalDouble(root, "radiusRangeMm", session.FitOptions?.RadiusRangeMm ?? 0.01),
                    CalibrationBoundaryFitter.MaximumRadiusRangeMm),
                FitDvdPitch = false,
                AdaptiveRobustScale = true,
                AutoRange = false,
            };
            result = CalibrationBoundaryFitter.Fit(target, segments, fitOptions);
            usedRange = fitOptions.RadiusRangeMm;
            points = segments.SelectMany(segment => segment.Points).ToArray();
            armCount = 2;
        }
        else
        {
            points = ReadPoints(root.GetProperty("points"));
            bool auto = OptionalBool(root, "autoRange", true);
            CalibrationFitOptions fitOptions = (session.FitOptions ?? new CalibrationFitOptions()) with
            {
                SearchCenter = null,
                RadiusRangeMm = OptionalDouble(root, "radiusRangeMm", session.FitOptions?.RadiusRangeMm ?? 0.02),
                FitDvdPitch = OptionalBool(root, "fitPitch", true) && !target.HasSingleRadialLine,
                AdaptiveRobustScale = true,
                AutoRange = auto,
            };
            CalibrationCrossTrace[] traces = [new(0, points)];
            (result, usedRange) = FitWithAutoRange(target, traces, fitOptions, auto);
            armCount = 1;
        }

        double[] radii = points.Select(p => Math.Sqrt(p.X * p.X + p.Y * p.Y)).ToArray();
        double minRadius = radii.Length > 0 ? radii.Min() : 0;
        double maxRadius = radii.Length > 0 ? radii.Max() : 0;

        WriteResult(options, writer =>
        {
            writer.WriteBoolean("succeeded", result.Succeeded);
            writer.WriteBoolean("boundaryLimited", result.BoundaryLimited);
            writer.WriteString("artwork", target.Artwork.ToString());
            writer.WriteNumber("radiusRangeMm", usedRange);
            writer.WriteNumber("pointCount", points.Length);
            WriteStrings(writer, "warnings", result.Warnings);
            writer.WriteStartArray("candidates");
            foreach (CalibrationFitCandidate candidate in result.Candidates)
            {
                writer.WriteStartObject();
                bool best = result.Succeeded && candidate.Parameters == result.BestParameters
                    && candidate.RotationRadians == result.RotationRadians;
                writer.WriteBoolean("best", best);
                // Boundary records only verify the best candidate; others are for comparison.
                writer.WriteBoolean("comparisonOnly", target.HasBoundaryPattern && !best);
                writer.WriteBoolean("residualAccepted", ResidualAccepted(candidate.RmsErrorMm, candidate.MaxErrorMm));
                writer.WriteNumber("rmsErrorMm", Finite(candidate.RmsErrorMm));
                writer.WriteNumber("maxErrorMm", Finite(candidate.MaxErrorMm));
                writer.WriteNumber("outlierCount", candidate.OutlierCount);
                writer.WriteNumber("rotationRadians", candidate.RotationRadians);
                WriteParameters(writer, "parameters", candidate.Parameters);
                WriteOutlines(writer, target, candidate, points, minRadius, maxRadius, armCount);
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
        });
        Console.WriteLine(result.Succeeded
            ? string.Create(CultureInfo.InvariantCulture,
                $"fit: {result.Candidates.Count} candidates, best rms {result.RmsErrorMm:0.###} mm")
            : "fit did not pass: " + string.Join(" | ", result.Warnings));
        return result.Succeeded ? 0 : 2;
    }

    // --session target.calibration.json --input request.json --output result.json
    // { photo: "photo.jpg", discToSourceMatrix9: [9 numbers], edges: [[xMm,yMm] x 6],
    //   physicalRadiusMm?: 60 }   or   { expectedOnly: true } for the guide radii alone.
    // edges are the six wide-band boundaries clicked along one radius from the centre
    // outwards (band 1 inner, band 1 outer, band 2 inner, ...), in rectified millimetres.
    private static int Coarse(Dictionary<string, string> options)
    {
        CalibrationSession session = CalibrationSessionJson.Load(Require(options, "session"));
        CalibrationTarget target = session.Target;
        if (!target.HasAngleSweep)
            throw new ArgumentException("calib-coarse needs a coarse (angle-band) calibration record.");

        using JsonDocument request = ReadRequest(options);
        JsonElement root = request.RootElement;
        IReadOnlyList<int> order = CalibrationRingFitter.WideBandEdgeOrder;
        double[] expected = ExpectedWideEdges(target, order);
        if (OptionalBool(root, "expectedOnly", false))
        {
            WriteResult(options, writer => WriteNumbers(writer, "expectedEdgesMm", expected));
            return 0;
        }
        CalibrationPoint[] edges = ReadPoints(root.GetProperty("edges"));
        if (edges.Length != order.Count)
            throw new ArgumentException($"Mark exactly {order.Count} band edges (inner and outer edge of each band).");
        double physicalRadius = OptionalDouble(root, "physicalRadiusMm", 60);

        var observations = new CalibrationRingObservation[edges.Length];
        double[] measured = new double[edges.Length];
        double previous = 0;
        for (int index = 0; index < edges.Length; index++)
        {
            double radius = Math.Sqrt(edges[index].X * edges[index].X + edges[index].Y * edges[index].Y);
            if (radius < 7.5 || radius > physicalRadius)
                throw new ArgumentException($"Edge {index + 1} is outside the disc between the hole and the rim.");
            if (radius <= previous)
                throw new ArgumentException($"Edge {index + 1} must be further out than edge {index}; mark them from the centre outwards.");
            previous = radius;
            measured[index] = radius;
            observations[index] = new CalibrationRingObservation(order[index], radius, [edges[index]]);
        }
        double?[] fromEnds = PredictInteriorEdges(expected, measured);

        CalibrationFitResult radial = CalibrationRingFitter.Fit(target, observations);
        CalibrationFitCandidate? estimate = radial.Candidates.FirstOrDefault();
        bool radialAccepted = radial.Succeeded && estimate is not null
            && estimate.Parameters.InnerRadiusMm >= 7.5 && estimate.Parameters.OuterRadiusMm <= physicalRadius
            && ResidualAccepted(estimate.RmsErrorMm, estimate.MaxErrorMm);
        double[] bearings = edges.Select(p => Math.Atan2(p.Y, p.X) * 180 / Math.PI).ToArray();
        bool oneRay = bearings.All(a => bearings.All(b => Math.Abs(Math.IEEERemainder(a - b, 360)) <= 3));

        CalibrationAngleSweepResult? sweep = null;
        string? sweepSkipped = null;
        if (!radialAccepted) sweepSkipped = "The band-edge estimate did not pass, so the angle marks were not read.";
        else if (!oneRay) sweepSkipped = "The six edges are not on one radius (within 3 degrees), so the angle marks were not read.";
        else
        {
            CalibrationPhotoTransform transform = new(ReadMatrix(root.GetProperty("discToSourceMatrix9")));
            string photoPath = ResolveBeside(Require(options, "session"), root.GetProperty("photo").GetString());
            BgraRaster photo = RasterCodec.LoadBgra32(photoPath, maxFileBytes: 64L * 1024 * 1024);
            sweep = CalibrationAngleSweepReader.Read(target, observations, physicalRadius + 3,
                CreatePhotoSampler(photo, transform));
        }

        CalibrationParameters? corrected = sweep?.Corrected is { } c
            && c.InnerRadiusMm >= 7.5 && c.OuterRadiusMm <= physicalRadius && c.OuterRadiusMm > c.InnerRadiusMm ? c : null;
        CalibrationParameters? chosen = corrected ?? (radialAccepted ? estimate!.Parameters : null);

        WriteResult(options, writer =>
        {
            writer.WriteBoolean("succeeded", chosen is not null);
            writer.WriteBoolean("bandEstimateAccepted", radialAccepted);
            writer.WriteBoolean("edgesOnOneRay", oneRay);
            WriteStrings(writer, "warnings", radial.Warnings);
            WriteNumbers(writer, "expectedEdgesMm", expected);
            // Per click: measured radius, the start geometry's radius, and (for edges 2-5)
            // the radius implied by edges 1 and 6 alone, which is what the 0.40 mm test checks.
            writer.WriteStartArray("edges");
            for (int index = 0; index < measured.Length; index++)
            {
                writer.WriteStartObject();
                writer.WriteNumber("radiusMm", measured[index]);
                writer.WriteNumber("expectedMm", expected[index]);
                if (fromEnds[index] is { } predicted)
                {
                    writer.WriteNumber("predictedFromEndsMm", predicted);
                    writer.WriteNumber("deviationFromEndsMm", measured[index] - predicted);
                }
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
            if (estimate is not null)
            {
                writer.WriteStartObject("bandEstimate");
                writer.WriteNumber("rmsErrorMm", Finite(estimate.RmsErrorMm));
                writer.WriteNumber("maxErrorMm", Finite(estimate.MaxErrorMm));
                WriteParameters(writer, "parameters", estimate.Parameters);
                writer.WriteEndObject();
            }
            writer.WriteStartObject("angleMarks");
            writer.WriteString("status", sweep?.Status.ToString() ?? "NotRead");
            if (sweepSkipped is not null) writer.WriteString("reason", sweepSkipped);
            writer.WriteNumber("stationCount", sweep?.StationCount ?? 0);
            writer.WriteNumber("coverageDegrees", Finite(sweep?.CoverageDegrees ?? 0));
            if (corrected is not null) WriteParameters(writer, "corrected", corrected);
            writer.WriteEndObject();
            if (chosen is not null)
            {
                // Wide bands assume constant pitch: only the radii are new measurements.
                // Keep the target's own sectors and pitch shape for the next target.
                WriteParameters(writer, "next", target.Parameters with
                {
                    InnerRadiusMm = chosen.InnerRadiusMm,
                    OuterRadiusMm = chosen.OuterRadiusMm,
                });
                writer.WriteString("nextSource", corrected is not null ? "angleMarks" : "bandEdges");
            }
        });
        Console.WriteLine(chosen is null
            ? "coarse estimate did not pass: " + string.Join(" | ", radial.Warnings)
            : string.Create(CultureInfo.InvariantCulture,
                $"coarse: {chosen.InnerRadiusMm:0.######} / {chosen.OuterRadiusMm:0.######} mm ({(corrected is not null ? "angle marks" : "band edges only")})"));
        return chosen is null ? 2 : 0;
    }

    /// <summary>RGB in [0,1] at disc millimetres (Y down), sampled straight from the
    /// unrectified photo through the homography; zero outside the photo.</summary>
    // --input request.json --output result.json
    // { kind?: "dvd" | "cd", innerRadiusMm, outerRadiusMm, totalSectors, channelBitNm? | velocityMmPerSecond?,
    //   pitchLinear?, pitchQuadratic?, pitchCubic?, steps? (default 69) }
    // For each radius r of the current geometry, finds the arc length s where the track reaches r,
    // then reports how much the track angle at s changes when one coefficient grows by 1 ppm
    // (1e-6). The generator draws the picture by this angle, so the change is how far the
    // picture content at r turns on the disc. Uses DvdTrackGeometry, the same spiral
    // the DVD and CD generators use. Small changes are linear, so the browser combines the
    // three rows for any slider setting.
    private static int PitchTwist(Dictionary<string, string> options)
    {
        using JsonDocument request = ReadRequest(options);
        JsonElement root = request.RootElement;
        bool cd = root.TryGetProperty("kind", out JsonElement kindName) && kindName.ValueKind == JsonValueKind.String
            && kindName.GetString()!.Equals("cd", StringComparison.OrdinalIgnoreCase);
        double inner = root.GetProperty("innerRadiusMm").GetDouble();
        double outer = root.GetProperty("outerRadiusMm").GetDouble();
        long sectors = root.GetProperty("totalSectors").GetInt64();
        double length = cd
            ? sectors / 75.0 * OptionalDouble(root, "velocityMmPerSecond", CdDiscParameters.StandardLinearVelocityMmPerSecond)
            : sectors * (double)CalibrationParameters.DvdChannelBitsPerSector
                * OptionalDouble(root, "channelBitNm", DvdStreamingOptions.StandardChannelBitLengthNm) * 1e-6;
        double[] c =
        [
            OptionalDouble(root, "pitchLinear", 0),
            OptionalDouble(root, "pitchQuadratic", 0),
            OptionalDouble(root, "pitchCubic", 0),
        ];
        int steps = (int)Math.Clamp(OptionalDouble(root, "steps", 69), 8, 400);
        const double Step = 10e-6; // 10 ppm: large enough to rise above interpolation noise, still linear.

        DvdTrackGeometry baseline = DvdTrackGeometry.Create(inner, outer, length, c[0], c[1], c[2]);
        double[] radii = new double[steps + 1];
        double[] arcs = new double[steps + 1];
        double[] angles = new double[steps + 1];
        for (int i = 0; i <= steps; i++)
        {
            double radius = inner + (outer - inner) * i / steps;
            radii[i] = radius;
            arcs[i] = ArcLengthAtRadius(baseline, radius);
            angles[i] = baseline.AngleAtArcLength(arcs[i]);
        }

        double[][] rows = new double[3][];
        for (int k = 0; k < 3; k++)
        {
            double[] trial = (double[])c.Clone();
            trial[k] += Step;
            DvdTrackGeometry changed = DvdTrackGeometry.Create(inner, outer, length, trial[0], trial[1], trial[2]);
            rows[k] = new double[steps + 1];
            for (int i = 0; i <= steps; i++)
                rows[k][i] = (changed.AngleAtArcLength(arcs[i]) - angles[i]) * 180 / Math.PI / (Step * 1e6);
        }

        WriteResult(options, writer =>
        {
            writer.WriteString("kind", cd ? "cd" : "dvd");
            writer.WriteNumber("trackLengthMm", length);
            writer.WriteNumber("trackPitchNm", baseline.TrackPitchMm * 1e6);
            writer.WriteNumber("totalTurns", baseline.TotalAngleRadians / (2 * Math.PI));
            WriteNumbers(writer, "radiiMm", radii);
            writer.WriteStartObject("degreesPerPpm");
            WriteNumbers(writer, "linear", rows[0]);
            WriteNumbers(writer, "quadratic", rows[1]);
            WriteNumbers(writer, "cubic", rows[2]);
            writer.WriteEndObject();
        });
        return 0;
    }

    private static double ArcLengthAtRadius(DvdTrackGeometry geometry, double radius)
    {
        if (radius <= geometry.InnerRadiusMm) return 0;
        if (radius >= geometry.OuterRadiusMm) return geometry.TrackLengthMm;
        double low = 0, high = geometry.TrackLengthMm;
        for (int iteration = 0; iteration < 90 && high - low > 1e-9; iteration++)
        {
            double middle = low + (high - low) / 2;
            if (geometry.RadiusAtArcLength(middle) < radius) low = middle; else high = middle;
        }
        return low + (high - low) / 2;
    }

    private static Func<double, double, Vector3> CreatePhotoSampler(BgraRaster photo, CalibrationPhotoTransform transform)
    {
        int width = photo.Width, height = photo.Height;
        byte[] pixels = photo.Pixels;
        double[] m = transform.DiscToSourceMatrix9;
        return (xMm, yMm) =>
        {
            double divisor = m[6] * xMm + m[7] * yMm + m[8];
            double x = (m[0] * xMm + m[1] * yMm + m[2]) / divisor;
            double y = (m[3] * xMm + m[4] * yMm + m[5]) / divisor;
            if (!double.IsFinite(x) || !double.IsFinite(y) || x < 0 || y < 0 || x >= width - 1 || y >= height - 1)
                return Vector3.Zero;
            int x0 = (int)x, y0 = (int)y;
            int top = 4 * (y0 * width + x0), bottom = top + 4 * width;
            float fx = (float)(x - x0), fy = (float)(y - y0);
            return Vector3.Lerp(Vector3.Lerp(Rgb(top), Rgb(top + 4), fx),
                Vector3.Lerp(Rgb(bottom), Rgb(bottom + 4), fx), fy) * (1f / 255);
        };

        Vector3 Rgb(int offset) => new(pixels[offset + 2], pixels[offset + 1], pixels[offset]);
    }

    /// <summary>Radii of the six wide-band edges under the target's own (start) geometry,
    /// in the same inner/outer order as <see cref="CalibrationRingFitter.WideBandEdgeOrder"/>.</summary>
    private static double[] ExpectedWideEdges(CalibrationTarget target, IReadOnlyList<int> order)
    {
        int count = target.VisibleRings.Count;
        if (order.Any(id => id >= 2 * count))
            throw new ArgumentException("This record's band layout is not the six-edge coarse target.");
        return order.Select(id => id < count
            ? target.VisibleRings[id].InnerRadiusMm
            : target.VisibleRings[id - count].RadiusMm + target.VisibleRings[id - count].WidthMm / 2).ToArray();
    }

    /// <summary>Edges 2-5 predicted from the measured first and last edges. Each edge's place
    /// between them comes from the start geometry in squared radius, which is linear in
    /// track position at constant pitch, the same interpolation CalibrationRingFitter uses.</summary>
    private static double?[] PredictInteriorEdges(double[] expected, double[] measured)
    {
        var predicted = new double?[measured.Length];
        double e0 = expected[0] * expected[0], e1 = expected[^1] * expected[^1];
        double r0 = measured[0] * measured[0], r1 = measured[^1] * measured[^1];
        if (e1 <= e0) return predicted;
        for (int index = 1; index < measured.Length - 1; index++)
        {
            double fraction = (expected[index] * expected[index] - e0) / (e1 - e0);
            predicted[index] = Math.Sqrt((1 - fraction) * r0 + fraction * r1);
        }
        return predicted;
    }

    private static void WriteNumbers(Utf8JsonWriter writer, string name, IEnumerable<double> values)
    {
        writer.WriteStartArray(name);
        foreach (double value in values) writer.WriteNumberValue(value);
        writer.WriteEndArray();
    }

    private static double[] ReadMatrix(JsonElement array)
    {
        if (array.ValueKind != JsonValueKind.Array || array.GetArrayLength() != 9)
            throw new ArgumentException("discToSourceMatrix9 must hold 9 numbers; rectify the photo first.");
        return array.EnumerateArray().Select(value => value.GetDouble()).ToArray();
    }

    /// <summary>The photo must sit in the same folder as the calibration record.</summary>
    private static string ResolveBeside(string recordPath, string? fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName) || Path.GetFileName(fileName) != fileName)
            throw new ArgumentException("photo must be a file name in the calibration folder.");
        string folder = Path.GetDirectoryName(Path.GetFullPath(recordPath)) ?? ".";
        return Path.Combine(folder, fileName);
    }

    private static bool ResidualAccepted(double rms, double max) =>
        double.IsFinite(rms) && double.IsFinite(max) && rms <= AcceptedRmsMm && max <= AcceptedMaxMm;

    private static void WriteStrings(Utf8JsonWriter writer, string name, IEnumerable<string> values)
    {
        writer.WriteStartArray(name);
        foreach (string value in values) writer.WriteStringValue(value);
        writer.WriteEndArray();
    }

    /// <summary>Same widening ladder as the desktop CalibrationViewModel: a boundary-clamped
    /// optimum is not a measurement, so widen until the answer is interior.</summary>
    private static (CalibrationFitResult Result, double Range) FitWithAutoRange(CalibrationTarget target,
        IReadOnlyList<CalibrationCrossTrace> traces, CalibrationFitOptions options, bool auto)
    {
        if (!auto) return (CalibrationCrossFitter.Fit(target, traces, options), options.RadiusRangeMm);
        double[] ranges = [options.RadiusRangeMm, 0.1, 0.5, 2, 5];
        CalibrationFitResult? best = null;
        CalibrationFitResult? last = null;
        double bestRange = options.RadiusRangeMm;
        foreach (double range in ranges.Where(r => r >= options.RadiusRangeMm).Distinct().OrderBy(r => r))
        {
            CalibrationFitResult result = CalibrationCrossFitter.Fit(target, traces, options with { RadiusRangeMm = range });
            last = result;
            if (result.Succeeded && !result.BoundaryLimited) return (result, range);
            if (result.Succeeded && (best is null || result.RmsErrorMm < best.RmsErrorMm))
            {
                best = result;
                bestRange = range;
            }
            if (!result.Succeeded && result.Candidates.Count == 0) break;
        }
        return (best ?? last ?? CalibrationCrossFitter.Fit(target, traces, options), bestRange);
    }

    private static void WriteOutlines(Utf8JsonWriter writer, CalibrationTarget target,
        CalibrationFitCandidate candidate, CalibrationPoint[] observed, double minRadius, double maxRadius, int armCount)
    {
        var outlines = new List<IReadOnlyList<CalibrationPoint>>();
        if (maxRadius > minRadius && minRadius > 0)
            for (int arm = 0; arm < armCount; arm++)
                outlines.Add(CalibrationCrossPrediction.GetOutline(target, candidate.Parameters,
                    minRadius, maxRadius, candidate.RotationRadians, armIndex: arm));

        writer.WriteStartArray("outlines");
        foreach (IReadOnlyList<CalibrationPoint> outline in outlines)
        {
            writer.WriteStartArray();
            int stride = Math.Max(1, (int)Math.Ceiling(outline.Count / (double)MaxOutlinePoints));
            for (int index = 0; index < outline.Count; index++)
            {
                if (index % stride != 0 && index != outline.Count - 1) continue;
                writer.WriteStartArray();
                writer.WriteNumberValue(outline[index].X);
                writer.WriteNumberValue(outline[index].Y);
                writer.WriteEndArray();
            }
            writer.WriteEndArray();
        }
        writer.WriteEndArray();

        // A point beyond a small multiple of the mean residual is visibly off the prediction.
        writer.WriteStartArray("outlierIndices");
        if (outlines.Count > 0 && outlines.All(outline => outline.Count >= 2))
        {
            double threshold = Math.Max(0.2, Finite(candidate.RmsErrorMm) * 2.5);
            for (int index = 0; index < observed.Length; index++)
                if (outlines.Min(outline => DistanceToPolyline(observed[index], outline)) > threshold)
                    writer.WriteNumberValue(index);
        }
        writer.WriteEndArray();
    }

    private static double DistanceToPolyline(CalibrationPoint point, IReadOnlyList<CalibrationPoint> line)
    {
        double best = double.PositiveInfinity;
        for (int index = 1; index < line.Count; index++)
        {
            CalibrationPoint a = line[index - 1], b = line[index];
            double dx = b.X - a.X, dy = b.Y - a.Y;
            double lengthSquared = dx * dx + dy * dy;
            double t = lengthSquared <= 0 ? 0
                : Math.Clamp(((point.X - a.X) * dx + (point.Y - a.Y) * dy) / lengthSquared, 0, 1);
            double ex = point.X - (a.X + t * dx), ey = point.Y - (a.Y + t * dy);
            best = Math.Min(best, Math.Sqrt(ex * ex + ey * ey));
        }
        return best;
    }

    private static void WriteParameters(Utf8JsonWriter writer, string name, CalibrationParameters parameters)
    {
        writer.WriteStartObject(name);
        writer.WriteString("kind", parameters.Kind.ToString().ToLowerInvariant());
        writer.WriteNumber("innerRadiusMm", parameters.InnerRadiusMm);
        writer.WriteNumber("outerRadiusMm", parameters.OuterRadiusMm);
        writer.WriteNumber("totalSectors", parameters.Sectors);
        if (parameters.UsableSectors is { } usable) writer.WriteNumber("usableSectors", usable);
        // LinearDensity is the DVD channel-bit length (nm) or the CD scanning velocity (mm/s).
        writer.WriteNumber("linearDensity", parameters.LinearDensity);
        if (parameters.Kind == CalibrationDiscKind.Cd) writer.WriteNumber("velocityMmPerSecond", parameters.LinearDensity);
        else writer.WriteNumber("channelBitNm", parameters.LinearDensity);
        writer.WriteNumber("pitchLinear", parameters.PitchLinear);
        writer.WriteNumber("pitchQuadratic", parameters.PitchQuadratic);
        writer.WriteNumber("pitchCubic", parameters.PitchCubic);
        writer.WriteEndObject();
    }

    private static CalibrationPoint[] ReadPoints(JsonElement array)
    {
        if (array.ValueKind != JsonValueKind.Array) throw new ArgumentException("Point lists must be JSON arrays of [x, y].");
        if (array.GetArrayLength() > 20_000) throw new ArgumentException("Too many points.");
        var points = new List<CalibrationPoint>(array.GetArrayLength());
        foreach (JsonElement item in array.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Array || item.GetArrayLength() != 2)
                throw new ArgumentException("Each point must be [x, y].");
            double x = item[0].GetDouble(), y = item[1].GetDouble();
            if (!double.IsFinite(x) || !double.IsFinite(y)) throw new ArgumentException("Point coordinates must be finite.");
            points.Add(new CalibrationPoint(x, y));
        }
        return points.ToArray();
    }

    private static JsonDocument ReadRequest(Dictionary<string, string> options)
    {
        string path = Require(options, "input");
        if (new FileInfo(path).Length > 4 * 1024 * 1024) throw new ArgumentException("Request file is too large.");
        return JsonDocument.Parse(File.ReadAllText(path));
    }

    private static void WriteResult(Dictionary<string, string> options, Action<Utf8JsonWriter> body)
    {
        string path = Path.GetFullPath(Require(options, "output-json", "output"));
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (FileStream stream = new(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (Utf8JsonWriter writer = new(stream, new JsonWriterOptions { Indented = true }))
            {
                writer.WriteStartObject();
                body(writer);
                writer.WriteEndObject();
            }
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            TryDelete(temporary);
        }
    }

    private static Dictionary<string, string> ParseOptions(ReadOnlySpan<string> arguments)
    {
        Dictionary<string, string> values = new(StringComparer.OrdinalIgnoreCase);
        for (int index = 0; index < arguments.Length; index++)
        {
            string argument = arguments[index];
            if (!argument.StartsWith("--", StringComparison.Ordinal) || argument.Length == 2)
                throw new ArgumentException($"Unexpected argument '{argument}'. Options must start with --.");
            int equals = argument.IndexOf('=');
            string key, value;
            if (equals >= 0)
            {
                key = argument[2..equals];
                value = argument[(equals + 1)..];
            }
            else
            {
                key = argument[2..];
                if (++index >= arguments.Length) throw new ArgumentException($"Missing value for --{key}.");
                value = arguments[index];
            }
            if (!values.TryAdd(key, value)) throw new ArgumentException($"Option --{key} was specified more than once.");
        }
        return values;
    }

    private static string Require(Dictionary<string, string> options, string key, string? alias = null)
    {
        if (options.TryGetValue(key, out string? value) && !string.IsNullOrWhiteSpace(value)) return value;
        if (alias is not null && options.TryGetValue(alias, out string? aliased) && !string.IsNullOrWhiteSpace(aliased))
            return aliased;
        throw new ArgumentException($"Missing required option --{key}.");
    }

    private static double OptionalDouble(JsonElement root, string name, double fallback) =>
        root.TryGetProperty(name, out JsonElement value) && value.ValueKind == JsonValueKind.Number
            ? value.GetDouble() : fallback;

    private static bool OptionalBool(JsonElement root, string name, bool fallback) =>
        root.TryGetProperty(name, out JsonElement value) && value.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? value.GetBoolean() : fallback;

    // Utf8JsonWriter rejects NaN and infinity; a failed residual is reported as -1.
    private static double Finite(double value) => double.IsFinite(value) ? value : -1;

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
