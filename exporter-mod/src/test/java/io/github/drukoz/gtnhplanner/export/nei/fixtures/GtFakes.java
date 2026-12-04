package io.github.drukoz.gtnhplanner.export.nei.fixtures;

import java.util.Arrays;
import java.util.Collection;

/**
 * Fake GregTech shapes for {@link io.github.drukoz.gtnhplanner.export.nei.GtReflect}, of both class-name
 * generations. GtReflect reads fields and methods by name, so only the names must match GT's: the cached recipe's
 * {@code mRecipe}, the recipe's {@code mEUt}, {@code mDuration} and {@code mSpecialValue}, a handler's
 * {@code recipeMap} (GT 2.7+, whose {@code unlocalizedName} is a field) or {@code mRecipeMapName}/{@code mRecipeMap}
 * (older GT), a machine's {@code mTier} and {@code getAvailableRecipeMaps} (a {@code Collection} in GT 2.7+, an
 * array in older GT), and the machine classes' simple names for the kind rule.
 */
public final class GtFakes {

    private GtFakes() {}

    // ---- GT 2.7+ generation: GTRecipe, GTNEIDefaultHandler-style, Collection recipe maps ----

    /** A GT 2.7+ {@code GTNEIDefaultHandler$CachedDefaultRecipe}: it holds its recipe in {@code mRecipe}. */
    public static final class CachedNew {

        public final RecipeNew mRecipe;

        public CachedNew(RecipeNew recipe) {
            mRecipe = recipe;
        }
    }

    /** A GT 2.7+ {@code GTRecipe} rate fields, with GT's names. */
    public static class RecipeNew {

        public final int mEUt;
        public final int mDuration;
        public final int mSpecialValue;

        public RecipeNew(int eut, int duration, int specialValue) {
            mEUt = eut;
            mDuration = duration;
            mSpecialValue = specialValue;
        }
    }

    /** GT 2.7+ {@code RecipeMap}: its unlocalized name is a public field. */
    public static final class MapNew {

        public final String unlocalizedName;
        private final int amperage;

        public MapNew(String unlocalizedName, int amperage) {
            this.unlocalizedName = unlocalizedName;
            this.amperage = amperage;
        }

        public int getAmperage() {
            return amperage;
        }
    }

    /** A GT 2.7+ {@code GTNEIDefaultHandler}: a {@code recipeMap} field. */
    public static final class HandlerNew {

        protected final MapNew recipeMap = new MapNew("gt.recipe.macerator", 8);
    }

    // ---- older generation: GT_Recipe, GT_GregTechRecipeHandler-style, array recipe maps ----

    /** An older {@code GT_GregTechRecipeHandler$GT_GregTechRecipe}: the same {@code mRecipe} field name. */
    public static final class CachedOld {

        public final RecipeOld mRecipe;

        public CachedOld(RecipeOld recipe) {
            mRecipe = recipe;
        }
    }

    /** An older {@code GT_Recipe}: the rate fields carry the same names. */
    public static class RecipeOld {

        public final int mEUt;
        public final int mDuration;
        public final int mSpecialValue;

        public RecipeOld(int eut, int duration, int specialValue) {
            mEUt = eut;
            mDuration = duration;
            mSpecialValue = specialValue;
        }
    }

    /** An older {@code GregTech_API.sRecipeMap} entry: the unlocalized name comes from a getter. */
    public static final class MapOld {

        private final String name;

        public MapOld(String name) {
            this.name = name;
        }

        public String getUnlocalizedName() {
            return name;
        }

        public int getAmperage() {
            return 2;
        }
    }

    /** An older handler: the map name as a string field. */
    public static final class HandlerOldByName {

        public final String mRecipeMapName = "gt.recipe.macerator";
    }

    /** An older handler: the map as a field whose name comes from a getter. */
    public static final class HandlerOldByMap {

        public final MapOld mRecipeMap = new MapOld("gt.recipe.blastfurnace");
    }

    // ---- machines ----

    /** GT's basic single-block machine, both generations inherit the kind rule through this simple name. */
    public static class MTEBasicMachine {}

    /** GT's multiblock base, GT 2.7+ name. */
    public static class MTEMultiBlockBase {}

    /** A tiered machine, GT 2.7+ ({@code MTETieredMachineBlock.mTier}). */
    public static class TieredNew extends MTEBasicMachine {

        public byte mTier = 1;

        public Collection<MapNew> getAvailableRecipeMaps() {
            return Arrays.asList(new MapNew("gt.recipe.macerator", 8));
        }
    }

    /** A tiered machine, older GT ({@code MTE_TieredMachineBlock.mTier}, array recipe maps). */
    public static class TieredOld extends MTE_BasicMachine {

        public byte mTier = 3;

        public MapOld[] getAvailableRecipeMaps() {
            return new MapOld[] {new MapOld("gt.recipe.macerator")};
        }
    }

    /** A machine without a tier, maps, or machine bases (a cable: GT cables extend MTEBase, not a machine). */
    public static class Cable {}

    /** A steam machine, GT 2.7+ name. */
    public static class MTESteamMacerator extends MTEBasicMachine {}

    /** A steam machine, older GT name. */
    public static class MTE_SteamMacerator extends MTE_BasicMachine {}

    /** A boiler (steam multiblock), GT 2.7+ name. */
    public static class MTEBasicGasBoiler extends MTEMultiBlockBase {}

    /** A combustion generator, extending the basic machine. */
    public static class MTECombustionGenerator extends MTEBasicMachine {}

    /** A large turbine, older GT names. */
    public static class MTE_LargeTurbine extends MTE_MultiBlockBase {}

    /** A multiblock controller, GT 2.7+ name. */
    public static class MTELargeChemicalPlant extends MTEMultiBlockBase {}

    /** A plain machine, GT 2.7+ name. */
    public static class MTEExtractor extends MTEBasicMachine {}

    // ---- older-generation machine bases, with the underscore simple names ----

    public static class MTE_BasicMachine {}

    public static class MTE_MultiBlockBase {}
}
