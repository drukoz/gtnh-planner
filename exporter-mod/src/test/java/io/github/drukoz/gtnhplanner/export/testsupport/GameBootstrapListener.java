package io.github.drukoz.gtnhplanner.export.testsupport;

import org.junit.platform.launcher.LauncherSession;
import org.junit.platform.launcher.LauncherSessionListener;

/** Runs the game bootstrap when the test JVM opens, before any test class is initialised. */
public final class GameBootstrapListener implements LauncherSessionListener {

    @Override
    public void launcherSessionOpened(LauncherSession session) {
        GameBootstrap.init();
    }
}
