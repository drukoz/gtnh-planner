package io.github.drukoz.gtnhplanner.export.nei;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

import io.github.drukoz.gtnhplanner.export.nei.fixtures.GtFakes;

/** GtReflect against fake GregTech classes of both naming generations. */
class GtReflectTest {

    @Test
    void readsRatesFromAGt27CachedRecipe() {
        GtReflect.Rates rates = GtReflect.ratesOf(new GtFakes.CachedNew(new GtFakes.RecipeNew(32, 200, 500)));
        assertEquals(32, rates.eut);
        assertEquals(200, rates.duration);
        assertEquals(500, rates.specialValue);
    }

    @Test
    void readsRatesFromAnOlderCachedRecipe() {
        GtReflect.Rates rates = GtReflect.ratesOf(new GtFakes.CachedOld(new GtFakes.RecipeOld(-2, 128, -200)));
        assertEquals(-2, rates.eut);
        assertEquals(128, rates.duration);
        assertEquals(-200, rates.specialValue);
    }

    @Test
    void aCachedRecipeWithoutAGtRecipeHasNoRates() {
        assertNull(GtReflect.ratesOf(new Object()));
    }

    @Test
    void readsTheRecipeMapOfAGt27HandlerFromItsField() {
        assertEquals("gt.recipe.macerator", GtReflect.mapNameOf(new GtFakes.HandlerNew()));
        assertTrue(GtReflect.isGtHandler(new GtFakes.HandlerNew()));
    }

    @Test
    void readsTheRecipeMapOfAnOlderHandlerFromItsNameField() {
        assertEquals("gt.recipe.macerator", GtReflect.mapNameOf(new GtFakes.HandlerOldByName()));
    }

    @Test
    void readsTheRecipeMapOfAnOlderHandlerFromItsMapGetter() {
        assertEquals("gt.recipe.blastfurnace", GtReflect.mapNameOf(new GtFakes.HandlerOldByMap()));
    }

    @Test
    void aHandlerWithoutAMapHasNoRecipeMap() {
        assertNull(GtReflect.mapNameOf(new Object()));
        assertNull(GtReflect.mapNameOf("a string"));
    }

    @Test
    void readsMetatileEntitiesFromTheGt27Api() {
        Object machine = new GtFakes.MTEExtractor();
        gregtech.api.GregTechAPI.METATILEENTITIES[2] = machine;
        assertEquals(machine, GtReflect.metaTileEntity(2));
        assertNull(GtReflect.metaTileEntity(3)); // a free slot
        assertNull(GtReflect.metaTileEntity(-1));
    }

    @Test
    void fallsBackToTheOlderApiForAnIdBeyondTheGt27Array() {
        Object machine = new GtFakes.Cable();
        gregtech.api.GregTech_API.METATILEENTITIES[100] = machine;
        assertEquals(machine, GtReflect.metaTileEntity(100));
        assertNull(GtReflect.metaTileEntity(1000));
    }

    @Test
    void readsTierAndAmpsOfAGt27Machine() {
        Object mte = new GtFakes.TieredNew();
        assertEquals(1, GtReflect.tierOf(mte));
        assertEquals(32L, GtReflect.voltageOf(GtReflect.tierOf(mte)));
        assertEquals(8, GtReflect.ampsOf(mte));
    }

    @Test
    void readsTierAndAmpsOfAnOlderMachine() {
        Object mte = new GtFakes.TieredOld();
        assertEquals(3, GtReflect.tierOf(mte));
        assertEquals(512L, GtReflect.voltageOf(GtReflect.tierOf(mte)));
        assertEquals(2, GtReflect.ampsOf(mte));
    }

    @Test
    void aMachineWithoutTierOrMapsLeavesThoseFieldsOut() {
        Object cable = new GtFakes.Cable();
        assertNull(GtReflect.tierOf(cable));
        assertNull(GtReflect.ampsOf(cable));
    }

    @Test
    void voltageFollowsGtLadder() {
        assertEquals(8L, GtReflect.voltageOf(0));
        assertEquals(32L, GtReflect.voltageOf(1));
        assertEquals(128L, GtReflect.voltageOf(2));
        assertEquals(2048L, GtReflect.voltageOf(4));
    }

    @Test
    void kindsFollowTheClassHierarchyOfBothGenerations() {
        assertEquals("basic", GtReflect.kindOf(new GtFakes.MTEExtractor()));
        assertEquals("basic", GtReflect.kindOf(new GtFakes.MTEBasicMachine()));
        assertEquals("multiblock", GtReflect.kindOf(new GtFakes.MTELargeChemicalPlant()));
        assertEquals("steam", GtReflect.kindOf(new GtFakes.MTESteamMacerator()));
        assertEquals("steam", GtReflect.kindOf(new GtFakes.MTE_SteamMacerator()));
        assertEquals("steam", GtReflect.kindOf(new GtFakes.MTEBasicGasBoiler()));
        assertEquals("generator", GtReflect.kindOf(new GtFakes.MTECombustionGenerator()));
        assertEquals("generator", GtReflect.kindOf(new GtFakes.MTE_LargeTurbine()));
        assertEquals("other", GtReflect.kindOf(new GtFakes.Cable()));
        assertEquals("other", GtReflect.kindOf(new Object()));
    }
}
