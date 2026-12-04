package io.github.drukoz.gtnhplanner.export;

import java.io.IOException;
import java.io.InputStream;
import java.util.Properties;

/**
 * What the jar was built against, from the resource {@code writeGtnhPlannerBuildInfo} (addon.gradle) writes into it at
 * build time. The manifest reports {@link #gtVersion()} as {@code builtAgainstGt}, so the loader can tell which
 * GregTech API a mismatching export was compiled for.
 */
public final class BuildInfo {

    /** Resource path, relative to the jar root. Absent in the development tree and in tests. */
    public static final String RESOURCE = "/gtnhplannerexport/build-info.properties";

    private BuildInfo() {}

    /**
     * The GT5-Unofficial version this jar was compiled against, or {@code null} when the jar carries no
     * {@value #RESOURCE} (a build that predates it, a bare {@code javac} tree).
     */
    public static String gtVersion() {
        try (InputStream in = BuildInfo.class.getResourceAsStream(RESOURCE)) {
            if (in == null) return null;
            Properties props = new Properties();
            props.load(in);
            String value = props.getProperty("gtVersion");
            return value == null || value.trim().isEmpty() ? null : value.trim();
        } catch (IOException e) {
            return null;
        }
    }
}
