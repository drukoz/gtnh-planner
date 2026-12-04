package io.github.drukoz.gtnhplanner.export.testsupport;

import java.lang.reflect.Field;

import net.minecraft.block.Block;
import net.minecraft.init.Blocks;
import net.minecraft.init.Items;
import net.minecraft.item.Item;

import cpw.mods.fml.common.Loader;

/**
 * Prepares the headless test JVM for the game's registries and Forge's fluid classes.
 *
 * <p>{@code FluidRegistry}'s static initialiser reads {@code Blocks.water}, and {@code FluidContainerRegistry}'s
 * reads the bucket items; those {@code Blocks}/{@code Items} fields are filled from the registries, which the game
 * fills in its bootstrap - whose first step, {@code Loader.instance()}, builds FML's {@code ModClassLoader}, and
 * that casts the JVM's application loader to launchwrapper's {@code LaunchClassLoader} and dies in a plain JVM.
 * So the test JVM installs an unconstructed {@link Loader} (Unsafe-allocated: the only thing the registry code
 * asks it is {@code activeModContainer()}, which answers null) and then runs the game's own registry filling -
 * {@code Block.registerBlocks()} and {@code Item.registerItems()} - and initialises {@code Blocks} and
 * {@code Items} through the now-filled registries. Everything ends up as the real objects of the real registries.
 *
 * <p>Call it as the first touch of any game class in the JVM (the LauncherSessionListener does): a class
 * initialised with an empty registry - {@code Blocks} first, then {@code Items} - stays null-filled for the
 * whole JVM, and the write is not repairable afterwards: the fields are static final and the sealed class
 * constant-folds them (the JDK silently ignores final-field writes through {@code Unsafe}).
 */
public final class GameBootstrap {

    private static boolean done;

    private GameBootstrap() {}

    public static synchronized void init() {
        if (done) {
            return;
        }
        done = true;
        try {
            Loader loader = (Loader) unsafe().allocateInstance(Loader.class);
            Field instance = Loader.class.getDeclaredField("instance");
            instance.setAccessible(true);
            instance.set(null, loader);

            Block.registerBlocks();
            Item.registerItems();
            Class.forName("net.minecraft.init.Blocks");
            Class.forName("net.minecraft.init.Items");
            if (Blocks.water == null || Items.bucket == null) {
                throw new IllegalStateException("game registries stayed empty in the test JVM");
            }
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("headless game bootstrap failed", e);
        }
    }

    private static sun.misc.Unsafe unsafe() throws ReflectiveOperationException {
        Field theUnsafe = sun.misc.Unsafe.class.getDeclaredField("theUnsafe");
        theUnsafe.setAccessible(true);
        return (sun.misc.Unsafe) theUnsafe.get(null);
    }
}
